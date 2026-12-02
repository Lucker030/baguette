import { useEffect, useState } from 'react'
import type { CreateScheduleInput, Provider, ScheduleKind, ScheduledJob } from '@shared/types'
import { useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'
import { LibraryHeader } from './LibraryHeader'
import { Toggle } from './Toggle'

const BTN =
  'rounded-md border border-line px-2.5 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40'
const BTN_PRIMARY =
  'rounded-md bg-copilot px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40'
const INPUT =
  'rounded-md border border-line bg-bg-base px-2.5 py-1.5 text-xs text-txt-base outline-none focus:border-copilot'

const SCHEDULE_PROVIDERS: Provider[] = ['claude', 'codex', 'antigravity', 'shell']

function describeSchedule(job: ScheduledJob): string {
  switch (job.kind) {
    case 'once':
      return job.runAt ? `一次性 · ${new Date(job.runAt).toLocaleString()}` : '一次性'
    case 'interval':
      return `每 ${job.everyMinutes ?? '?'} 分鐘`
    case 'daily':
      return `每日 ${job.dailyTime ?? ''}`
    case 'cron':
      return `Cron · ${job.cronExpr ?? ''}`
  }
}

function formatNextRun(ts: number | null): string {
  if (ts === null) return '未排程'
  const diffMs = ts - Date.now()
  const clock = new Date(ts).toLocaleString()
  if (diffMs <= 0) return `即將執行（${clock}）`
  const mins = Math.round(diffMs / 60_000)
  if (mins < 60) return `${mins} 分鐘後（${clock}）`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours} 小時後（${clock}）`
  return clock
}

export function SchedulesPanel(): JSX.Element {
  const { settings, pushToast } = useApp()
  const [jobs, setJobs] = useState<ScheduledJob[]>([])
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  // Form state
  const [name, setName] = useState('')
  const [kind, setKind] = useState<ScheduleKind>('daily')
  const [delayMinutes, setDelayMinutes] = useState('10')
  const [everyMinutes, setEveryMinutes] = useState('60')
  const [dailyTime, setDailyTime] = useState('09:00')
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5')
  const [provider, setProvider] = useState<Provider>('claude')
  const [groupId, setGroupId] = useState<string>('')
  const [cwd, setCwd] = useState(settings?.defaultCwd ?? '')
  const [model, setModel] = useState('')
  const [readOnly, setReadOnly] = useState(true)
  const [prompt, setPrompt] = useState('')

  const reload = async (): Promise<void> => {
    setLoading(true)
    try {
      const list = (await window.api.listSchedules?.()) ?? []
      setJobs(list)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
    const off = window.api.onSchedulesChanged?.((next) => setJobs(next))
    return () => off?.()
  }, [])

  useEffect(() => {
    if (!cwd && settings?.defaultCwd) setCwd(settings.defaultCwd)
  }, [cwd, settings?.defaultCwd])

  const resetForm = (): void => {
    setName('')
    setPrompt('')
    setModel('')
    setCreating(false)
  }

  const submit = async (): Promise<void> => {
    if (!name.trim() || !prompt.trim()) return
    const input: CreateScheduleInput = {
      name: name.trim(),
      kind,
      provider,
      prompt: prompt.trim(),
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(groupId ? { groupId } : {}),
      ...(model.trim() && provider !== 'shell' ? { model: model.trim() } : {}),
      readOnly: provider === 'shell' ? false : readOnly
    }
    if (kind === 'once') input.delayMinutes = Number(delayMinutes)
    if (kind === 'interval') input.everyMinutes = Number(everyMinutes)
    if (kind === 'daily') input.dailyTime = dailyTime.trim()
    if (kind === 'cron') input.cronExpr = cronExpr.trim()

    try {
      await window.api.createSchedule?.(input)
      resetForm()
      pushToast('已新增排程工作')
    } catch (e) {
      pushToast(`新增排程失敗：${(e as Error).message}`)
    }
  }

  const browseCwd = async (): Promise<void> => {
    const picked = await window.api.pickDirectory?.()
    if (picked) setCwd(picked)
  }

  const handleToggle = async (job: ScheduledJob, enabled: boolean): Promise<void> => {
    try {
      await window.api.toggleSchedule?.(job.id, enabled)
    } catch (e) {
      pushToast(`切換失敗：${(e as Error).message}`)
    }
  }

  const handleRunNow = async (job: ScheduledJob): Promise<void> => {
    setBusyId(job.id)
    try {
      await window.api.runScheduleNow?.(job.id)
      pushToast(`已觸發排程「${job.name}」`)
    } catch (e) {
      pushToast(`執行失敗：${(e as Error).message}`)
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (job: ScheduledJob): Promise<void> => {
    if (!window.confirm(`確定要刪除排程「${job.name}」嗎？`)) return
    try {
      await window.api.deleteSchedule?.(job.id)
    } catch (e) {
      pushToast(`刪除失敗：${(e as Error).message}`)
    }
  }

  const groups = settings?.groups ?? []

  return (
    <div className="flex h-full flex-col">
      <LibraryHeader>
        <span className="text-sm font-medium">排程工作</span>
        <span className="text-xs text-txt-dim">{jobs.length} 個</span>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => setCreating((c) => !c)} className={BTN_PRIMARY}>
            {creating ? '收起表單' : '＋ 新增排程'}
          </button>
          <button onClick={() => void reload()} className={BTN} title="重新整理">
            ⟳
          </button>
        </div>
      </LibraryHeader>

      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <div className="mx-auto max-w-3xl space-y-4">
          {creating && (
            <div className="space-y-3 rounded-lg border border-line bg-bg-panel p-4">
              <div className="text-sm font-medium">新增 AI 排程工作</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="block text-[11px] text-txt-dim">工作名稱</span>
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：每日專案檢查"
                    className={`w-full ${INPUT}`}
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-txt-dim">排程類型</span>
                  <select
                    value={kind}
                    onChange={(e) => setKind(e.target.value as ScheduleKind)}
                    className={`w-full ${INPUT}`}
                  >
                    <option value="once">一次性（延遲幾分鐘）</option>
                    <option value="interval">定時（每隔幾分鐘）</option>
                    <option value="daily">每日（固定時間）</option>
                    <option value="cron">Cron 表達式（5 欄）</option>
                  </select>
                </label>

                {kind === 'once' && (
                  <label className="space-y-1">
                    <span className="block text-[11px] text-txt-dim">幾分鐘後執行</span>
                    <input
                      type="number"
                      min={1}
                      value={delayMinutes}
                      onChange={(e) => setDelayMinutes(e.target.value)}
                      className={`w-full ${INPUT}`}
                    />
                  </label>
                )}

                {kind === 'interval' && (
                  <label className="space-y-1">
                    <span className="block text-[11px] text-txt-dim">間隔分鐘數（1–10080）</span>
                    <input
                      type="number"
                      min={1}
                      max={10080}
                      value={everyMinutes}
                      onChange={(e) => setEveryMinutes(e.target.value)}
                      className={`w-full ${INPUT}`}
                    />
                  </label>
                )}

                {kind === 'daily' && (
                  <label className="space-y-1">
                    <span className="block text-[11px] text-txt-dim">每日時間（24 小時制 HH:MM）</span>
                    <input
                      value={dailyTime}
                      onChange={(e) => setDailyTime(e.target.value)}
                      placeholder="09:00"
                      className={`w-full font-mono ${INPUT}`}
                    />
                  </label>
                )}

                {kind === 'cron' && (
                  <label className="space-y-1">
                    <span className="block text-[11px] text-txt-dim">Cron（分 時 日 月 週）</span>
                    <input
                      value={cronExpr}
                      onChange={(e) => setCronExpr(e.target.value)}
                      placeholder="0 9 * * 1-5"
                      className={`w-full font-mono ${INPUT}`}
                    />
                  </label>
                )}

                <label className="space-y-1">
                  <span className="block text-[11px] text-txt-dim">目標 CLI</span>
                  <select
                    value={provider}
                    onChange={(e) => {
                      const next = e.target.value as Provider
                      setProvider(next)
                      if (next === 'shell') setReadOnly(false)
                    }}
                    className={`w-full ${INPUT}`}
                  >
                    {SCHEDULE_PROVIDERS.map((p) => (
                      <option key={p} value={p}>
                        {PROVIDER_UI[p].label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-txt-dim">側欄群組（選填）</span>
                  <select value={groupId} onChange={(e) => setGroupId(e.target.value)} className={`w-full ${INPUT}`}>
                    <option value="">使用目前選擇的群組</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </label>

                {provider !== 'shell' && (
                  <label className="space-y-1">
                    <span className="block text-[11px] text-txt-dim">模型（選填）</span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="留空使用預設模型"
                      className={`w-full ${INPUT}`}
                    />
                  </label>
                )}

                <div className="space-y-1 sm:col-span-2">
                  <span className="block text-[11px] text-txt-dim">工作目錄</span>
                  <div className="flex gap-2">
                    <input
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      placeholder="留空使用預設目錄"
                      className={`flex-1 ${INPUT}`}
                    />
                    <button onClick={() => void browseCwd()} className={BTN}>
                      瀏覽…
                    </button>
                  </div>
                </div>
              </div>

              {provider !== 'shell' && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-txt-dim">
                  <input
                    type="checkbox"
                    checked={readOnly}
                    onChange={(e) => setReadOnly(e.target.checked)}
                    className="h-3.5 w-3.5 accent-copilot"
                  />
                  以唯讀模式開啟（建議：只分析與回報，不改檔）
                </label>
              )}

              <label className="block space-y-1">
                <span className="block text-[11px] text-txt-dim">
                  {provider === 'shell' ? '要執行的指令' : '要送給 AI 的提示詞'}
                </span>
                <textarea
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder={provider === 'shell' ? '例如：git status' : '例如：幫我檢查最近的錯誤 log 並整理摘要'}
                  className={`w-full resize-y ${INPUT}`}
                />
              </label>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => void submit()}
                  disabled={!name.trim() || !prompt.trim()}
                  className={BTN_PRIMARY}
                >
                  建立排程
                </button>
                <button onClick={resetForm} className={BTN}>
                  取消
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="py-8 text-center text-xs text-txt-dim">載入中…</div>
          ) : jobs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line py-10 text-center text-xs text-txt-dim">
              還沒有排程工作。點擊右上角「＋ 新增排程」建立定時 AI 任務。
            </div>
          ) : (
            <ul className="space-y-2.5">
              {jobs.map((job) => {
                const ui = PROVIDER_UI[job.provider]
                return (
                  <li
                    key={job.id}
                    className="rounded-lg border border-line bg-bg-panel px-4 py-3 transition-colors"
                  >
                    <div className="flex flex-wrap items-center gap-2.5">
                      <Toggle on={job.enabled} onChange={(v) => void handleToggle(job, v)} />
                      <span className="text-sm font-medium text-txt-base">{job.name}</span>
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                        style={{ background: `${ui.color}22`, color: ui.color }}
                      >
                        {ui.label}
                      </span>
                      {job.readOnly && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                          唯讀
                        </span>
                      )}
                      {job.lastStatus === 'running' && (
                        <span className="rounded bg-copilot/20 px-1.5 py-0.5 text-[10px] text-copilot">執行中</span>
                      )}
                      {job.lastStatus === 'ok' && (
                        <span className="rounded bg-green-500/15 px-1.5 py-0.5 text-[10px] text-green-400">成功</span>
                      )}
                      {job.lastStatus === 'error' && (
                        <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-400">失敗</span>
                      )}

                      <div className="ml-auto flex items-center gap-1.5">
                        <button
                          onClick={() => void handleRunNow(job)}
                          disabled={busyId === job.id || job.lastStatus === 'running'}
                          className={BTN}
                        >
                          立即執行
                        </button>
                        <button
                          onClick={() => void handleDelete(job)}
                          className="rounded-md border border-line px-2.5 py-1.5 text-xs text-txt-dim hover:border-red-500/50 hover:text-red-400"
                        >
                          刪除
                        </button>
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-txt-dim">
                      <span>{describeSchedule(job)}</span>
                      <span>下次：{formatNextRun(job.nextRunAt)}</span>
                      <span>已執行 {job.runCount} 次</span>
                      {job.cwd && <span className="truncate max-w-[260px]" title={job.cwd}>{job.cwd}</span>}
                    </div>

                    <div className="mt-2 line-clamp-2 rounded bg-bg-base/70 px-2.5 py-1.5 font-mono text-[11px] text-txt-dim">
                      {job.prompt}
                    </div>

                    {job.lastError && (
                      <div className="mt-2 text-[11px] text-red-400">上次錯誤：{job.lastError}</div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
