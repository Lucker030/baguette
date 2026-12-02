import { useState } from 'react'
import type { Provider, SessionInfo } from '@shared/types'
import { MODEL_NAME_RE, isAccountProvider } from '@shared/types'
import { sessionLabel, useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'
import { ProviderSwitch } from './ProviderSwitch'

/** Providers whose CLI takes `--model` (pty-manager's modelArgs). */
const MODEL_PROVIDERS: Provider[] = ['claude', 'codex', 'antigravity']

/**
 * One-click models per CLI. Claude Code's aliases are stable; the others are
 * just common names — anything else goes in the text field.
 */
const MODEL_PRESETS: Partial<Record<Provider, string[]>> = {
  claude: ['opus', 'sonnet', 'haiku'],
  codex: ['gpt-5.6-terra', 'gpt-5-codex', 'gpt-5'],
  antigravity: ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-carbon-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high']
}

const PILL =
  'flex max-w-[160px] items-center gap-1 rounded-md border border-line px-2 py-0.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base'

const VIEW_TITLE: Record<string, string> = {
  skills: 'Skills 庫',
  devices: '內網裝置',
  schedules: '排程工作',
  settings: '設定'
}

export function TopBar(): JSX.Element {
  const state = useApp()
  const { sessions, activeId, view, sidebarCollapsed, toggleSidebar, setPaletteOpen } = state
  const active = sessions.find((s) => s.id === activeId)
  const title = VIEW_TITLE[view]

  return (
    <header className="flex items-center justify-between gap-4 border-b border-line bg-bg-panel px-3 py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <button
          onClick={() => void toggleSidebar()}
          title={sidebarCollapsed ? '展開側欄（Ctrl+B）' : '收合側欄（Ctrl+B）'}
          aria-label={sidebarCollapsed ? '展開側欄' : '收合側欄'}
          className="shrink-0 rounded px-1.5 py-0.5 text-sm text-txt-dim hover:bg-bg-hover hover:text-txt-base"
        >
          {sidebarCollapsed ? '»' : '«'}
        </button>
        {title ? (
          <span className="text-sm font-medium">{title}</span>
        ) : view === 'terminal' && active ? (
          <>
            <span
              className="shrink-0 rounded px-2 py-0.5 text-xs font-semibold"
              style={{ background: `${PROVIDER_UI[active.provider].color}22`, color: PROVIDER_UI[active.provider].color }}
            >
              {PROVIDER_UI[active.provider].label}
            </span>
            <span className="min-w-0 truncate text-sm font-medium text-txt-base">
              {sessionLabel(state, active.id)}
            </span>
            {isAccountProvider(active.provider) && <AccountPill session={active} />}
            {MODEL_PROVIDERS.includes(active.provider) && <ModelPill session={active} />}
          </>
        ) : (
          <span className="text-sm text-txt-dim">baguette</span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          onClick={() => setPaletteOpen(true)}
          title="開啟快速命令列（Ctrl+K）"
          className="flex items-center gap-1.5 rounded-md border border-line bg-bg-base px-2.5 py-1 text-xs text-txt-dim transition-colors hover:bg-bg-hover hover:text-txt-base"
        >
          <span>指令</span>
          <kbd className="font-mono text-[10px] opacity-75">⌃K</kbd>
        </button>
        <ProviderSwitch />
      </div>
    </header>
  )
}

/** The tab's account; picking another restarts the tab under it. */
function AccountPill({ session }: { session: SessionInfo }): JSX.Element {
  const { settings, switchSessionAccount, pushToast } = useApp()
  const accounts = (settings?.accounts ?? []).filter((a) => a.provider === session.provider)
  const current = session.accountId ?? 'default'
  const label = accounts.find((a) => a.id === current)?.label ?? '預設帳號'
  return (
    <select
      value={accounts.some((a) => a.id === current) ? current : 'default'}
      title={`這個分頁的帳號：${label}（換帳號會重開分頁，開始新的對話）`}
      aria-label="分頁帳號"
      onChange={(e) => {
        const next = e.target.value
        if (next === current) return
        if (!window.confirm('換帳號會用新帳號重開這個分頁，開始新的對話（舊對話屬於原帳號）。確定？')) return
        void switchSessionAccount(session.id, next === 'default' ? null : next).catch((err: unknown) =>
          pushToast(`無法切換帳號：${(err as Error).message}`)
        )
      }}
      className={`${PILL} bg-bg-panel outline-none`}
    >
      <option value="default">預設帳號</option>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>
          {a.label}
        </option>
      ))}
    </select>
  )
}

/** The tab's model; picking one restarts the CLI with --model and resumes the conversation. */
function ModelPill({ session }: { session: SessionInfo }): JSX.Element {
  const { setSessionModel, pushToast } = useApp()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const apply = (model: string): void => {
    setOpen(false)
    setDraft('')
    if (model === (session.model ?? '')) return
    void setSessionModel(session.id, model).catch((err: unknown) => pushToast(`無法切換模型：${(err as Error).message}`))
  }
  const valid = MODEL_NAME_RE.test(draft.trim())
  return (
    <div className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        title="這個分頁的模型（換模型會重開 CLI 並接續對話）"
        className={PILL}
      >
        <span className="truncate">{session.model || '預設模型'}</span>
        <span className="text-[10px]">▾</span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute left-0 top-full z-20 mt-1 w-56 space-y-1 rounded-lg border border-line bg-bg-panel p-2 shadow-lg">
            {(MODEL_PRESETS[session.provider] ?? []).map((m) => (
              <button
                key={m}
                onClick={() => apply(m)}
                className={`block w-full rounded px-2 py-1 text-left text-xs hover:bg-bg-hover ${
                  m === session.model ? 'text-copilot' : 'text-txt-base'
                }`}
              >
                {m}
              </button>
            ))}
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && valid) apply(draft.trim())
                if (e.key === 'Escape') setOpen(false)
              }}
              placeholder="其他模型名稱，Enter 套用"
              className={`w-full rounded border bg-bg-base px-2 py-1 text-xs outline-none ${
                draft && !valid ? 'border-red-500/60' : 'border-line focus:border-copilot'
              }`}
            />
            <button
              onClick={() => apply('')}
              disabled={!session.model}
              className="block w-full rounded px-2 py-1 text-left text-xs text-txt-dim hover:bg-bg-hover disabled:opacity-40"
            >
              回預設
            </button>
          </div>
        </>
      )}
    </div>
  )
}


