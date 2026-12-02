import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { CreateScheduleInput, Provider, ScheduleKind, ScheduledJob } from '../shared/types'
import { MODEL_NAME_RE, PROVIDERS } from '../shared/types'
import { writeFileAtomic } from './atomic-write'

// AI scheduled jobs: run a prompt (or shell command) in a visible tab on a
// one-shot, interval, daily, or 5-field cron schedule. No Electron imports so
// unit tests can exercise both cron parsing and timer dispatch directly.

const SCHEDULE_KINDS: ScheduleKind[] = ['once', 'interval', 'daily', 'cron']
const DAILY_TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/
const MAX_INTERVAL_MINUTES = 10_080 // 7 days
const MAX_CRON_SCAN_MINUTES = 366 * 24 * 60

export interface ParsedCron {
  minute: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

function parseCronField(field: string, min: number, max: number, label: string, normalizeDow = false): Set<number> {
  const out = new Set<number>()
  const parts = field.split(',')
  for (const rawPart of parts) {
    const part = rawPart.trim()
    if (!part) throw new Error(`cron ${label} 欄位格式錯誤：${field}`)
    const slashIdx = part.indexOf('/')
    let rangeStr = part
    let step = 1
    if (slashIdx !== -1) {
      rangeStr = part.slice(0, slashIdx)
      const stepStr = part.slice(slashIdx + 1)
      if (!/^\d+$/.test(stepStr)) throw new Error(`cron ${label} 步進值無效：${part}`)
      step = Number(stepStr)
      if (!Number.isInteger(step) || step < 1) throw new Error(`cron ${label} 步進值必須 >= 1：${part}`)
    }
    let start: number
    let end: number
    if (rangeStr === '*') {
      start = min
      end = max
    } else if (rangeStr.includes('-')) {
      const [a, b, extra] = rangeStr.split('-')
      if (extra !== undefined || !/^\d+$/.test(a) || !/^\d+$/.test(b)) {
        throw new Error(`cron ${label} 範圍格式錯誤：${part}`)
      }
      start = Number(a)
      end = Number(b)
      if (start < min || end > max || start > end) {
        throw new Error(`cron ${label} 範圍超出 ${min}-${max}：${part}`)
      }
    } else {
      if (!/^\d+$/.test(rangeStr)) throw new Error(`cron ${label} 數值無效：${part}`)
      start = Number(rangeStr)
      if (start < min || start > max) throw new Error(`cron ${label} 超出範圍 ${min}-${max}：${part}`)
      end = slashIdx !== -1 ? max : start
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v)
    }
  }
  if (out.size === 0) throw new Error(`cron ${label} 沒有任何有效數值：${field}`)
  return out
}

/**
 * Parse a standard 5-field cron expression (`min hour dom month dow`).
 * Supports `*`, `*\/n`, `a-b`, `a-b/n`, `a,b`, and numbers; dow treats 7 as 0 (Sunday).
 */
export function parseCronExpr(expr: string): ParsedCron {
  if (typeof expr !== 'string') throw new Error('cron 表達式必須是字串')
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`cron 表達式必須剛好有 5 個欄位（分 時 日 月 週），收到 ${fields.length} 個`)
  }
  const [minF, hourF, domF, monthF, dowF] = fields
  return {
    minute: parseCronField(minF, 0, 59, 'minute'),
    hour: parseCronField(hourF, 0, 23, 'hour'),
    dom: parseCronField(domF, 1, 31, 'dom'),
    month: parseCronField(monthF, 1, 12, 'month'),
    dow: parseCronField(dowF, 0, 7, 'dow', true),
    domWildcard: domF === '*',
    dowWildcard: dowF === '*'
  }
}

/**
 * Compute the next local wall-clock timestamp (ms) strictly after `fromMs`.
 * Returns `null` when disabled or no future run exists (e.g. a past `'once'` job).
 */
export function computeNextRun(
  job: Pick<ScheduledJob, 'kind' | 'enabled' | 'runAt' | 'everyMinutes' | 'dailyTime' | 'cronExpr'>,
  fromMs = Date.now()
): number | null {
  if (!job.enabled) return null
  switch (job.kind) {
    case 'once': {
      if (!job.runAt) return null
      const ts = Date.parse(job.runAt)
      return Number.isFinite(ts) && ts > fromMs ? ts : null
    }
    case 'interval': {
      const mins = job.everyMinutes
      if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 1 || mins > MAX_INTERVAL_MINUTES) return null
      return fromMs + Math.round(mins) * 60_000
    }
    case 'daily': {
      const m = typeof job.dailyTime === 'string' ? DAILY_TIME_RE.exec(job.dailyTime.trim()) : null
      if (!m) return null
      const hh = Number(m[1])
      const mm = Number(m[2])
      const d = new Date(fromMs)
      d.setSeconds(0, 0)
      d.setHours(hh, mm, 0, 0)
      if (d.getTime() <= fromMs) {
        d.setDate(d.getDate() + 1)
        d.setHours(hh, mm, 0, 0)
      }
      return d.getTime()
    }
    case 'cron': {
      if (!job.cronExpr) return null
      const parsed = parseCronExpr(job.cronExpr)
      const cursor = new Date(fromMs)
      cursor.setSeconds(0, 0)
      cursor.setMinutes(cursor.getMinutes() + 1)
      for (let i = 0; i < MAX_CRON_SCAN_MINUTES; i++) {
        const month = cursor.getMonth() + 1
        if (!parsed.month.has(month)) {
          cursor.setMonth(cursor.getMonth() + 1, 1)
          cursor.setHours(0, 0, 0, 0)
          continue
        }
        const dom = cursor.getDate()
        const dow = cursor.getDay()
        const dayMatch =
          parsed.domWildcard && parsed.dowWildcard
            ? true
            : parsed.domWildcard
              ? parsed.dow.has(dow)
              : parsed.dowWildcard
                ? parsed.dom.has(dom)
                : parsed.dom.has(dom) || parsed.dow.has(dow)
        if (!dayMatch) {
          cursor.setDate(cursor.getDate() + 1)
          cursor.setHours(0, 0, 0, 0)
          continue
        }
        const hour = cursor.getHours()
        if (!parsed.hour.has(hour)) {
          cursor.setHours(hour + 1, 0, 0, 0)
          continue
        }
        const minute = cursor.getMinutes()
        if (parsed.minute.has(minute)) {
          return cursor.getTime()
        }
        cursor.setMinutes(minute + 1, 0, 0)
      }
      return null
    }
  }
}

export interface JobSchedulerDeps {
  filePath: string
  execute: (job: ScheduledJob) => Promise<void>
  log?: { info(m: string): void; warn(m: string): void }
  now?: () => number
}

function cleanShortString(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  return s ? s.slice(0, maxLen) : undefined
}

function validateKind(v: unknown): ScheduleKind {
  if (typeof v === 'string' && (SCHEDULE_KINDS as string[]).includes(v)) return v as ScheduleKind
  throw new Error(`排程類型必須是 ${SCHEDULE_KINDS.join(' / ')}`)
}

function validateProvider(v: unknown): Provider {
  if (typeof v === 'string' && (PROVIDERS as string[]).includes(v)) return v as Provider
  throw new Error(`provider 必須是 ${PROVIDERS.join(' / ')}`)
}

export class JobScheduler extends EventEmitter {
  private jobs: ScheduledJob[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight = new Set<string>()
  private readonly now: () => number

  constructor(private readonly deps: JobSchedulerDeps) {
    super()
    this.now = deps.now ?? (() => Date.now())
    this.load()
  }

  private load(): void {
    try {
      if (!existsSync(this.deps.filePath)) {
        this.jobs = []
        return
      }
      const raw = JSON.parse(readFileSync(this.deps.filePath, 'utf8'))
      if (!Array.isArray(raw)) {
        this.jobs = []
        return
      }
      const now = this.now()
      let dirty = false
      const loaded: ScheduledJob[] = []
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const j = item as Partial<ScheduledJob>
        if (typeof j.id !== 'string' || typeof j.name !== 'string' || typeof j.prompt !== 'string') continue
        if (!SCHEDULE_KINDS.includes(j.kind as ScheduleKind)) continue
        if (!PROVIDERS.includes(j.provider as Provider)) continue
        const job: ScheduledJob = {
          id: j.id,
          name: j.name.slice(0, 80),
          enabled: j.enabled !== false,
          kind: j.kind as ScheduleKind,
          ...(typeof j.runAt === 'string' ? { runAt: j.runAt } : {}),
          ...(typeof j.everyMinutes === 'number' ? { everyMinutes: j.everyMinutes } : {}),
          ...(typeof j.dailyTime === 'string' ? { dailyTime: j.dailyTime } : {}),
          ...(typeof j.cronExpr === 'string' ? { cronExpr: j.cronExpr } : {}),
          provider: j.provider as Provider,
          prompt: j.prompt,
          ...(typeof j.cwd === 'string' ? { cwd: j.cwd } : {}),
          ...(j.groupId === null || typeof j.groupId === 'string' ? { groupId: j.groupId } : {}),
          ...(typeof j.accountId === 'string' ? { accountId: j.accountId } : {}),
          ...(typeof j.model === 'string' ? { model: j.model } : {}),
          ...(typeof j.readOnly === 'boolean' ? { readOnly: j.readOnly } : {}),
          ...(typeof j.targetTabId === 'string' ? { targetTabId: j.targetTabId } : {}),
          ...(typeof j.createdBy === 'string' ? { createdBy: j.createdBy } : {}),
          createdAt: typeof j.createdAt === 'number' ? j.createdAt : now,
          nextRunAt: typeof j.nextRunAt === 'number' ? j.nextRunAt : null,
          ...(typeof j.lastRunAt === 'number' ? { lastRunAt: j.lastRunAt } : {}),
          ...(j.lastStatus === 'running' || j.lastStatus === 'ok' || j.lastStatus === 'error'
            ? { lastStatus: j.lastStatus }
            : {}),
          ...(typeof j.lastError === 'string' ? { lastError: j.lastError } : {}),
          runCount: typeof j.runCount === 'number' && Number.isFinite(j.runCount) ? j.runCount : 0
        }
        // Reset stale 'running' state left over from a previous crash/quit.
        if (job.lastStatus === 'running') {
          job.lastStatus = 'error'
          job.lastError = '上次執行因程式關閉而中斷'
          dirty = true
        }
        // Recompute missing nextRunAt for enabled jobs on startup.
        if (job.enabled && job.nextRunAt === null) {
          try {
            job.nextRunAt = computeNextRun(job, now)
            dirty = true
          } catch {
            job.enabled = false
            job.nextRunAt = null
            dirty = true
          }
        }
        loaded.push(job)
      }
      this.jobs = loaded
      if (dirty) this.persist()
    } catch {
      this.jobs = []
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.deps.filePath), { recursive: true })
      writeFileAtomic(this.deps.filePath, JSON.stringify(this.jobs, null, 2))
    } catch (e) {
      this.deps.log?.warn(`scheduler: failed to save ${this.deps.filePath}: ${(e as Error).message}`)
    }
  }

  private changed(): void {
    this.persist()
    this.emit('changed', this.list())
  }

  list(): ScheduledJob[] {
    return this.jobs.map((j) => ({ ...j }))
  }

  get(id: string): ScheduledJob | undefined {
    const j = this.jobs.find((x) => x.id === id)
    return j ? { ...j } : undefined
  }

  create(raw: CreateScheduleInput | unknown, createdBy?: string): ScheduledJob {
    if (!raw || typeof raw !== 'object') throw new Error('排程設定必須是物件')
    const input = raw as Record<string, unknown>
    const name = cleanShortString(input.name, 80)
    if (!name) throw new Error('排程名稱不能為空')
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (!prompt) throw new Error('提示詞或指令不能為空')
    if (prompt.length > 50_000) throw new Error('提示詞超過 50,000 字元上限')

    const kind = validateKind(input.kind)
    const provider = validateProvider(input.provider)
    const enabled = input.enabled !== false

    let model: string | undefined
    if (typeof input.model === 'string' && input.model.trim()) {
      model = input.model.trim()
      if (!MODEL_NAME_RE.test(model)) throw new Error(`無效的模型名稱：${model}`)
    }

    const now = this.now()
    const owner = cleanShortString(createdBy, 64)
    const job: ScheduledJob = {
      id: randomUUID().slice(0, 12),
      name,
      enabled,
      kind,
      provider,
      prompt,
      ...(cleanShortString(input.cwd, 1000) ? { cwd: cleanShortString(input.cwd, 1000) } : {}),
      ...(input.groupId === null || typeof input.groupId === 'string' ? { groupId: input.groupId } : {}),
      ...(cleanShortString(input.accountId, 80) ? { accountId: cleanShortString(input.accountId, 80) } : {}),
      ...(model ? { model } : {}),
      ...(typeof input.readOnly === 'boolean' ? { readOnly: input.readOnly } : {}),
      ...(cleanShortString(input.targetTabId, 64) ? { targetTabId: cleanShortString(input.targetTabId, 64) } : {}),
      ...(owner ? { createdBy: owner } : {}),
      createdAt: now,
      nextRunAt: null,
      runCount: 0
    }

    this.applyTimingFields(job, input, now)
    job.nextRunAt = computeNextRun(job, now)
    this.jobs.push(job)
    this.deps.log?.info(`scheduler: created job "${job.name}" (${job.id}, ${job.kind})`)
    this.changed()
    return { ...job }
  }

  private applyTimingFields(job: ScheduledJob, input: Record<string, unknown>, now: number): void {
    delete job.runAt
    delete job.everyMinutes
    delete job.dailyTime
    delete job.cronExpr
    switch (job.kind) {
      case 'once': {
        if (typeof input.delayMinutes === 'number' && Number.isFinite(input.delayMinutes) && input.delayMinutes > 0) {
          job.runAt = new Date(now + Math.round(input.delayMinutes * 60_000)).toISOString()
        } else if (typeof input.runAt === 'string' && Number.isFinite(Date.parse(input.runAt))) {
          job.runAt = new Date(Date.parse(input.runAt)).toISOString()
        } else {
          throw new Error('一次性排程需要有效的 runAt（ISO 時間）或 delayMinutes（正數）')
        }
        break
      }
      case 'interval': {
        const mins = Number(input.everyMinutes)
        if (!Number.isFinite(mins) || mins < 1 || mins > MAX_INTERVAL_MINUTES) {
          throw new Error(`定時排程的 everyMinutes 必須介於 1 到 ${MAX_INTERVAL_MINUTES} 分鐘`)
        }
        job.everyMinutes = Math.round(mins)
        break
      }
      case 'daily': {
        const dt = typeof input.dailyTime === 'string' ? input.dailyTime.trim() : ''
        if (!DAILY_TIME_RE.test(dt)) throw new Error('每日排程的 dailyTime 格式必須是 HH:MM（24 小時制）')
        const [h, m] = dt.split(':')
        job.dailyTime = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`
        break
      }
      case 'cron': {
        const expr = typeof input.cronExpr === 'string' ? input.cronExpr.trim() : ''
        parseCronExpr(expr)
        job.cronExpr = expr
        break
      }
    }
  }

  update(id: string, rawPatch: unknown): ScheduledJob | null {
    const idx = this.jobs.findIndex((x) => x.id === id)
    if (idx === -1) return null
    if (!rawPatch || typeof rawPatch !== 'object') throw new Error('更新內容必須是物件')
    const patch = rawPatch as Record<string, unknown>
    const existing = this.jobs[idx]
    // Validate and build on a clone so a rejected patch never mutates live state.
    const candidate: ScheduledJob = { ...existing }

    if (patch.name !== undefined) {
      const name = cleanShortString(patch.name, 80)
      if (!name) throw new Error('排程名稱不能為空')
      candidate.name = name
    }
    if (patch.prompt !== undefined) {
      const prompt = typeof patch.prompt === 'string' ? patch.prompt.trim() : ''
      if (!prompt) throw new Error('提示詞或指令不能為空')
      if (prompt.length > 50_000) throw new Error('提示詞超過 50,000 字元上限')
      candidate.prompt = prompt
    }
    if (patch.provider !== undefined) candidate.provider = validateProvider(patch.provider)
    const enabledChanged = typeof patch.enabled === 'boolean' && patch.enabled !== existing.enabled
    if (typeof patch.enabled === 'boolean') candidate.enabled = patch.enabled
    if (patch.cwd !== undefined) candidate.cwd = cleanShortString(patch.cwd, 1000)
    if (patch.groupId === null || typeof patch.groupId === 'string') candidate.groupId = patch.groupId
    if (patch.accountId !== undefined) candidate.accountId = cleanShortString(patch.accountId, 80)
    if (patch.model !== undefined) {
      const m = typeof patch.model === 'string' ? patch.model.trim() : ''
      if (m && !MODEL_NAME_RE.test(m)) throw new Error(`無效的模型名稱：${m}`)
      candidate.model = m || undefined
    }
    if (typeof patch.readOnly === 'boolean') candidate.readOnly = patch.readOnly
    if (patch.targetTabId !== undefined) candidate.targetTabId = cleanShortString(patch.targetTabId, 64)

    const timingTouched =
      patch.kind !== undefined ||
      patch.runAt !== undefined ||
      patch.delayMinutes !== undefined ||
      patch.everyMinutes !== undefined ||
      patch.dailyTime !== undefined ||
      patch.cronExpr !== undefined

    const now = this.now()
    if (timingTouched) {
      if (patch.kind !== undefined) candidate.kind = validateKind(patch.kind)
      const merged: Record<string, unknown> = {
        runAt: patch.runAt ?? candidate.runAt,
        delayMinutes: patch.delayMinutes,
        everyMinutes: patch.everyMinutes ?? candidate.everyMinutes,
        dailyTime: patch.dailyTime ?? candidate.dailyTime,
        cronExpr: patch.cronExpr ?? candidate.cronExpr
      }
      this.applyTimingFields(candidate, merged, now)
    }

    if (timingTouched || enabledChanged) {
      candidate.nextRunAt = candidate.enabled ? computeNextRun(candidate, now) : null
    }

    this.jobs[idx] = candidate
    this.changed()
    return { ...candidate }
  }

  delete(id: string): boolean {
    const idx = this.jobs.findIndex((x) => x.id === id)
    if (idx === -1) return false
    const [removed] = this.jobs.splice(idx, 1)
    this.deps.log?.info(`scheduler: deleted job "${removed.name}" (${id})`)
    this.changed()
    return true
  }

  toggle(id: string, enabled: boolean): ScheduledJob | null {
    const job = this.jobs.find((x) => x.id === id)
    if (!job) return null
    job.enabled = !!enabled
    job.nextRunAt = job.enabled ? computeNextRun(job, this.now()) : null
    this.changed()
    return { ...job }
  }

  async runNow(id: string): Promise<ScheduledJob | null> {
    const job = this.jobs.find((x) => x.id === id)
    if (!job) return null
    if (this.inFlight.has(id)) throw new Error(`排程「${job.name}」正在執行中`)
    await this.dispatch(job, false)
    return this.get(id) ?? null
  }

  start(pollMs = 15_000): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), pollMs)
    // Run an immediate check in case a job became due while starting.
    void this.tick()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Exposed for tests to drive due-job checks deterministically. */
  async tick(): Promise<void> {
    const now = this.now()
    const due = this.jobs.filter(
      (j) => j.enabled && j.nextRunAt !== null && j.nextRunAt <= now && !this.inFlight.has(j.id)
    )
    await Promise.all(due.map((j) => this.dispatch(j, true)))
  }

  private async dispatch(job: ScheduledJob, scheduled: boolean): Promise<void> {
    this.inFlight.add(job.id)
    const now = this.now()
    job.lastStatus = 'running'
    job.lastRunAt = now
    delete job.lastError
    if (scheduled) {
      if (job.kind === 'once') {
        job.enabled = false
        job.nextRunAt = null
      } else {
        job.nextRunAt = computeNextRun(job, now)
      }
    }
    this.changed()

    try {
      this.deps.log?.info(`scheduler: running job "${job.name}" (${job.id})`)
      await this.deps.execute({ ...job })
      job.lastStatus = 'ok'
      job.runCount += 1
    } catch (e) {
      job.lastStatus = 'error'
      job.lastError = e instanceof Error ? e.message : String(e)
      job.runCount += 1
      this.deps.log?.warn(`scheduler: job "${job.name}" (${job.id}) failed: ${job.lastError}`)
    } finally {
      this.inFlight.delete(job.id)
      this.changed()
    }
  }
}
