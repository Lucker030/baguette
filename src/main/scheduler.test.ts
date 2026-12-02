import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeNextRun, JobScheduler, parseCronExpr } from './scheduler'

describe('parseCronExpr', () => {
  it('parses wildcards, steps, ranges, lists, and dow=7 as Sunday', () => {
    const p = parseCronExpr('*/15 9-17 1,15 * 0,7')
    expect([...p.minute]).toEqual([0, 15, 30, 45])
    expect([...p.hour]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...p.dom]).toEqual([1, 15])
    expect(p.month.size).toBe(12)
    expect([...p.dow]).toEqual([0])
  })

  it('rejects malformed expressions', () => {
    expect(() => parseCronExpr('* * *')).toThrow()
    expect(() => parseCronExpr('60 * * * *')).toThrow()
    expect(() => parseCronExpr('*/0 * * * *')).toThrow()
    expect(() => parseCronExpr('5-2 * * * *')).toThrow()
    expect(() => parseCronExpr('abc * * * *')).toThrow()
  })
})

describe('computeNextRun', () => {
  it('computes once, interval, daily, and cron next timestamps', () => {
    const base = new Date(2026, 5, 10, 14, 30, 0, 0).getTime()
    expect(computeNextRun({ kind: 'once', enabled: true, runAt: new Date(base + 60_000).toISOString() }, base)).toBe(
      base + 60_000
    )
    expect(computeNextRun({ kind: 'once', enabled: true, runAt: new Date(base - 1000).toISOString() }, base)).toBeNull()
    expect(computeNextRun({ kind: 'interval', enabled: true, everyMinutes: 10 }, base)).toBe(base + 600_000)
    expect(computeNextRun({ kind: 'interval', enabled: false, everyMinutes: 10 }, base)).toBeNull()

    // Daily later today vs tomorrow
    const laterToday = computeNextRun({ kind: 'daily', enabled: true, dailyTime: '15:00' }, base)
    expect(laterToday).toBe(new Date(2026, 5, 10, 15, 0, 0, 0).getTime())
    const tomorrow = computeNextRun({ kind: 'daily', enabled: true, dailyTime: '09:00' }, base)
    expect(tomorrow).toBe(new Date(2026, 5, 11, 9, 0, 0, 0).getTime())

    // Cron every 15 min after 14:30 -> 14:45
    const nextCron = computeNextRun({ kind: 'cron', enabled: true, cronExpr: '*/15 * * * *' }, base)
    expect(nextCron).toBe(new Date(2026, 5, 10, 14, 45, 0, 0).getTime())
  })
})

describe('JobScheduler', () => {
  const dirs: string[] = []
  const makeDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'baguette-sched-'))
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('creates, persists, toggles, updates, and deletes jobs', () => {
    const filePath = join(makeDir(), 'schedules.json')
    const clock = new Date(2026, 5, 10, 10, 0, 0, 0).getTime()
    const sched = new JobScheduler({ filePath, execute: async () => {}, now: () => clock })

    const job = sched.create({
      name: '每日檢查',
      kind: 'daily',
      dailyTime: '11:00',
      provider: 'claude',
      prompt: '檢查 git status'
    })
    expect(job.enabled).toBe(true)
    expect(job.nextRunAt).toBe(new Date(2026, 5, 10, 11, 0, 0, 0).getTime())
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toHaveLength(1)

    const off = sched.toggle(job.id, false)
    expect(off?.enabled).toBe(false)
    expect(off?.nextRunAt).toBeNull()

    const updated = sched.update(job.id, { enabled: true, kind: 'interval', everyMinutes: 30 })
    expect(updated?.kind).toBe('interval')
    expect(updated?.nextRunAt).toBe(clock + 30 * 60_000)

    expect(sched.delete(job.id)).toBe(true)
    expect(sched.list()).toHaveLength(0)
  })

  it('disables once jobs after firing and resets stale running status on reload', async () => {
    const filePath = join(makeDir(), 'schedules.json')
    let clock = new Date(2026, 5, 10, 10, 0, 0, 0).getTime()
    const exec = vi.fn(async () => {})
    const sched = new JobScheduler({ filePath, execute: exec, now: () => clock })

    const job = sched.create({
      name: '一次性提醒',
      kind: 'once',
      delayMinutes: 5,
      provider: 'shell',
      prompt: 'echo hi'
    })

    clock += 6 * 60_000
    await sched.tick()
    expect(exec).toHaveBeenCalledTimes(1)
    const after = sched.get(job.id)
    expect(after?.enabled).toBe(false)
    expect(after?.nextRunAt).toBeNull()
    expect(after?.lastStatus).toBe('ok')
    expect(after?.runCount).toBe(1)

    // Simulate a crash while running
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    raw[0].lastStatus = 'running'
    writeFileSync(filePath, JSON.stringify(raw))

    const reloaded = new JobScheduler({ filePath, execute: exec, now: () => clock })
    expect(reloaded.get(job.id)?.lastStatus).toBe('error')
  })

  it('prevents overlapping runNow while a job is already in flight', async () => {
    const filePath = join(makeDir(), 'schedules.json')
    let finish!: () => void
    const exec = vi.fn(() => new Promise<void>((r) => (finish = r)))
    const sched = new JobScheduler({ filePath, execute: exec })

    const job = sched.create({
      name: '長任務',
      kind: 'interval',
      everyMinutes: 60,
      provider: 'codex',
      prompt: 'run tests'
    })

    const first = sched.runNow(job.id)
    await expect(sched.runNow(job.id)).rejects.toThrow(/執行中/)
    finish()
    const res = await first
    expect(res?.lastStatus).toBe('ok')
    expect(res?.runCount).toBe(1)
  })

  it('keeps live job intact on invalid update and preserves nextRunAt on non-timing edits', () => {
    const filePath = join(makeDir(), 'schedules.json')
    let clock = new Date(2026, 5, 10, 10, 0, 0, 0).getTime()
    const sched = new JobScheduler({ filePath, execute: async () => {}, now: () => clock })

    const job = sched.create({
      name: '原名',
      kind: 'interval',
      everyMinutes: 15,
      provider: 'claude',
      prompt: 'old'
    })
    const origNext = job.nextRunAt

    // Invalid timing patch must not corrupt the stored job.
    expect(() => sched.update(job.id, { kind: 'cron', cronExpr: 'bad cron' })).toThrow()
    const afterBad = sched.get(job.id)
    expect(afterBad?.kind).toBe('interval')
    expect(afterBad?.everyMinutes).toBe(15)
    expect(afterBad?.nextRunAt).toBe(origNext)

    // Non-timing edit after time passes must preserve nextRunAt.
    clock += 10 * 60_000
    const renamed = sched.update(job.id, { name: '新名', prompt: 'new' })
    expect(renamed?.name).toBe('新名')
    expect(renamed?.nextRunAt).toBe(origNext)
  })
})
