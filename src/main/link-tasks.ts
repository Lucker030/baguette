import { randomUUID } from 'node:crypto'

// Asynchronous prompts for baguette-link devices (docs/link-protocol.md §6.1):
// `send` queues and returns a task id at once, `get_result` reads it later,
// so no MCP call ever waits minutes for a model.
//
// One task at a time per tab, FIFO, at most MAX_WAITING behind it. A task
// starts only when the tab has been quiet for a moment, so a person who is in
// the middle of something in that tab isn't talked over.

export const MAX_WAITING = 5
export const IDLE_BEFORE_START_MS = 3_000
export const TAB_BUSY_GIVE_UP_MS = 10 * 60_000
export const KEEP_TASKS_MS = 24 * 3600_000
export const MAX_TASKS_PER_DEVICE = 200

export type TaskStatus = 'queued' | 'running' | 'done' | 'error'

export interface LinkTask {
  id: string
  deviceId: string
  tab: string
  prompt: string
  status: TaskStatus
  result: string | null
  error: { code: string; message: string } | null
  queuedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export class TaskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** What the tab printed before it failed, kept as the task's result. */
    readonly partial?: string
  ) {
    super(message)
  }
}

export interface TaskRunner {
  /** ms since the tab last printed anything (Infinity if never). */
  quietFor(tab: string): number
  /** Right before starting: is the tab still there and still allowed for this device? */
  check(tab: string, deviceId: string): 'ok' | 'not_found' | 'tab_exited'
  /** Type the prompt and wait for the answer. */
  run(tab: string, prompt: string): Promise<{ result: string; settled: boolean }>
}

export interface TaskQueueOpts {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Called whenever a task changes state (audit log, GUI). */
  onChange?: (t: LinkTask) => void
}

export class LinkTaskQueue {
  private tasks = new Map<string, LinkTask>()
  /** Per tab: ids waiting (not yet running). */
  private waiting = new Map<string, string[]>()
  /** Tabs whose worker loop is running. */
  private workers = new Set<string>()
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly runner: TaskRunner,
    private readonly opts: TaskQueueOpts = {}
  ) {
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** Queue a prompt. Throws TaskError('busy') when MAX_WAITING are already queued for the tab. */
  submit(deviceId: string, tab: string, prompt: string): { task: LinkTask; position: number } {
    this.prune()
    const q = this.waiting.get(tab) ?? []
    if (q.length >= MAX_WAITING) throw new TaskError('busy', `tab already has ${MAX_WAITING} tasks waiting; try again later`)
    const task: LinkTask = {
      id: randomUUID(),
      deviceId,
      tab,
      prompt,
      status: 'queued',
      result: null,
      error: null,
      queuedAt: this.now(),
      startedAt: null,
      finishedAt: null
    }
    this.tasks.set(task.id, task)
    q.push(task.id)
    this.waiting.set(tab, q)
    const position = q.length - 1 + (this.isRunning(tab) ? 1 : 0)
    this.changed(task)
    void this.work(tab)
    return { task, position }
  }

  /** A task, only for the device that created it. */
  get(deviceId: string, id: unknown): LinkTask | undefined {
    const t = typeof id === 'string' ? this.tasks.get(id) : undefined
    return t && t.deviceId === deviceId ? t : undefined
  }

  /** Queued or running on this tab. */
  pending(tab: string): number {
    return (this.waiting.get(tab)?.length ?? 0) + (this.isRunning(tab) ? 1 : 0)
  }

  /** Everything, for the GUI. */
  all(): LinkTask[] {
    return [...this.tasks.values()]
  }

  /** Drop every task of a revoked device (queued ones never start). */
  forgetDevice(deviceId: string): void {
    for (const [tab, q] of this.waiting) {
      this.waiting.set(
        tab,
        q.filter((id) => this.tasks.get(id)?.deviceId !== deviceId)
      )
    }
    for (const t of this.tasks.values()) if (t.deviceId === deviceId && t.status !== 'running') this.tasks.delete(t.id)
  }

  private isRunning(tab: string): boolean {
    for (const t of this.tasks.values()) if (t.tab === tab && t.status === 'running') return true
    return false
  }

  private async work(tab: string): Promise<void> {
    if (this.workers.has(tab)) return
    this.workers.add(tab)
    try {
      for (;;) {
        const q = this.waiting.get(tab)
        const id = q?.shift()
        if (!id) break
        const task = this.tasks.get(id)
        if (!task) continue // device revoked meanwhile
        await this.runOne(task)
      }
    } finally {
      this.workers.delete(tab)
      this.waiting.delete(tab)
    }
  }

  private async runOne(task: LinkTask): Promise<void> {
    // Wait for the tab to be quiet: someone may be using it.
    const t0 = this.now()
    while (this.runner.quietFor(task.tab) < IDLE_BEFORE_START_MS) {
      if (this.now() - t0 > TAB_BUSY_GIVE_UP_MS) {
        return this.fail(task, 'tab_busy', 'the tab stayed busy for 10 minutes; task not sent')
      }
      await this.sleep(500)
    }
    // Permission and existence are checked again now, not just at submit:
    // the tab may have closed or switched account while this waited.
    const ok = this.runner.check(task.tab, task.deviceId)
    if (ok !== 'ok') return this.fail(task, ok, ok === 'tab_exited' ? 'the tab has exited' : 'no such tab')
    task.status = 'running'
    task.startedAt = this.now()
    this.changed(task)
    try {
      const { result, settled } = await this.runner.run(task.tab, task.prompt)
      task.result = result
      if (!settled) {
        task.status = 'error'
        task.error = { code: 'timeout', message: 'no complete answer within the time limit; result holds what arrived' }
      } else {
        task.status = 'done'
      }
    } catch (e) {
      const code = e instanceof TaskError ? e.code : 'internal'
      task.status = 'error'
      task.error = { code, message: (e as Error).message }
      if (e instanceof TaskError && e.partial !== undefined) task.result = e.partial
    }
    task.finishedAt = this.now()
    this.changed(task)
  }

  private fail(task: LinkTask, code: string, message: string): void {
    task.status = 'error'
    task.error = { code, message }
    task.finishedAt = this.now()
    this.changed(task)
  }

  private changed(t: LinkTask): void {
    try {
      this.opts.onChange?.(t)
    } catch {
      /* a listener's problem must not break the queue */
    }
  }

  private prune(): void {
    const now = this.now()
    const byDevice = new Map<string, LinkTask[]>()
    for (const t of this.tasks.values()) {
      if (t.finishedAt !== null && now - t.finishedAt > KEEP_TASKS_MS) {
        this.tasks.delete(t.id)
        continue
      }
      const list = byDevice.get(t.deviceId) ?? []
      list.push(t)
      byDevice.set(t.deviceId, list)
    }
    for (const list of byDevice.values()) {
      const finished = list.filter((t) => t.finishedAt !== null).sort((a, b) => a.queuedAt - b.queuedAt)
      for (let i = 0; i < finished.length && list.length - i > MAX_TASKS_PER_DEVICE; i++) this.tasks.delete(finished[i].id)
    }
  }
}
