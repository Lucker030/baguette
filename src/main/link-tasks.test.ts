import { describe, expect, it } from 'vitest'
import { LinkTaskQueue, MAX_WAITING, TaskError, type TaskRunner } from './link-tasks'

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

function fakeRunner(over: Partial<TaskRunner> = {}) {
  const runs: { tab: string; prompt: string; done: ReturnType<typeof deferred<{ result: string; settled: boolean }>> }[] = []
  const runner: TaskRunner = {
    quietFor: () => Infinity,
    check: () => 'ok',
    run: (tab, prompt) => {
      const done = deferred<{ result: string; settled: boolean }>()
      runs.push({ tab, prompt, done })
      return done.promise
    },
    ...over
  }
  return { runner, runs }
}

describe('LinkTaskQueue', () => {
  it('returns at once, runs one task per tab at a time, FIFO', async () => {
    const { runner, runs } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    const a = q.submit('dev', 't1', 'first')
    const b = q.submit('dev', 't1', 'second')
    expect(a.position).toBe(0)
    expect(b.position).toBe(1)
    await tick()
    expect(runs.map((r) => r.prompt)).toEqual(['first'])
    expect(q.get('dev', a.task.id)!.status).toBe('running')
    expect(q.get('dev', b.task.id)!.status).toBe('queued')
    runs[0].done.resolve({ result: 'answer 1', settled: true })
    await tick()
    await tick()
    expect(q.get('dev', a.task.id)).toMatchObject({ status: 'done', result: 'answer 1' })
    expect(runs.map((r) => r.prompt)).toEqual(['first', 'second'])
    runs[1].done.resolve({ result: 'answer 2', settled: true })
    await tick()
    await tick()
    expect(q.get('dev', b.task.id)!.status).toBe('done')
    expect(q.pending('t1')).toBe(0)
  })

  it('different tabs run in parallel', async () => {
    const { runner, runs } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    q.submit('dev', 't1', 'a')
    q.submit('dev', 't2', 'b')
    await tick()
    expect(runs.length).toBe(2)
  })

  it(`answers busy beyond ${MAX_WAITING} waiting`, () => {
    const { runner } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    q.submit('dev', 't1', 'running') // starts at once: not waiting
    for (let i = 0; i < MAX_WAITING; i++) q.submit('dev', 't1', `w${i}`)
    expect(q.pending('t1')).toBe(MAX_WAITING + 1)
    expect(() => q.submit('dev', 't1', 'one too many')).toThrow(TaskError)
  })

  it('only the creating device can read a task', () => {
    const { runner } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    const { task } = q.submit('dev-a', 't1', 'x')
    expect(q.get('dev-b', task.id)).toBeUndefined()
    expect(q.get('dev-a', task.id)).toBeDefined()
  })

  it('re-checks permission right before starting', async () => {
    const { runner, runs } = fakeRunner({ check: () => 'not_found' })
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    const { task } = q.submit('dev', 't1', 'x')
    await tick()
    expect(runs).toEqual([])
    expect(q.get('dev', task.id)).toMatchObject({ status: 'error', error: { code: 'not_found' } })
  })

  it('waits for a busy tab to go quiet, and gives up after 10 minutes', async () => {
    let now = 0
    const { runner, runs } = fakeRunner({ quietFor: () => 0 })
    const q = new LinkTaskQueue(runner, {
      now: () => now,
      sleep: async (ms) => {
        now += ms
      }
    })
    const { task } = q.submit('dev', 't1', 'x')
    for (let i = 0; i < 50 && q.get('dev', task.id)!.status === 'queued'; i++) await tick()
    expect(runs).toEqual([])
    expect(q.get('dev', task.id)).toMatchObject({ status: 'error', error: { code: 'tab_busy' } })
  })

  it('an unsettled answer is a timeout error that keeps the partial result', async () => {
    const { runner, runs } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    const { task } = q.submit('dev', 't1', 'x')
    await tick()
    runs[0].done.resolve({ result: 'half an answer', settled: false })
    await tick()
    await tick()
    expect(q.get('dev', task.id)).toMatchObject({ status: 'error', result: 'half an answer', error: { code: 'timeout' } })
  })

  it('forgetDevice drops its queued tasks so they never start', async () => {
    const { runner, runs } = fakeRunner()
    const q = new LinkTaskQueue(runner, { sleep: async () => {} })
    q.submit('keep', 't1', 'first')
    const gone = q.submit('revoked', 't1', 'second')
    await tick()
    q.forgetDevice('revoked')
    runs[0].done.resolve({ result: '', settled: true })
    await tick()
    await tick()
    expect(runs.map((r) => r.prompt)).toEqual(['first'])
    expect(q.get('revoked', gone.task.id)).toBeUndefined()
  })
})
