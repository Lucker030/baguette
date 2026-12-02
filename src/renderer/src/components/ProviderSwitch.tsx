import { useState } from 'react'
import { useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'
import type { Provider } from '@shared/types'

const ORDER: Provider[] = ['claude', 'codex', 'copilot', 'antigravity', 'shell']
const RESUMABLE: Provider[] = ['claude', 'codex', 'antigravity']
const PICKABLE: Provider[] = ['claude', 'codex']

/**
 * Compact split action button for launching a new CLI session.
 * Main button opens the active/default available CLI; the split chevron lists
 * all 5 CLIs with inline resume/pick pills.
 */
export function ProviderSwitch(): JSX.Element {
  const { providers, providersLoaded, creating, sessions, activeId, createSession, continueSession, pickSession } =
    useApp()
  const [open, setOpen] = useState(false)

  const activeProvider = sessions.find((s) => s.id === activeId)?.provider
  const availableList = ORDER.filter((id) => providers.find((p) => p.id === id)?.available)
  const defaultProvider: Provider =
    (activeProvider && availableList.includes(activeProvider) ? activeProvider : availableList[0]) ?? 'claude'
  const canLaunchDefault = providersLoaded && availableList.length > 0 && !creating
  const defaultUi = PROVIDER_UI[defaultProvider]

  return (
    <div className="relative flex items-center">
      <div className="flex items-center rounded-md border border-line bg-bg-elev">
        <button
          disabled={!canLaunchDefault}
          title={
            !providersLoaded
              ? '正在偵測已安裝的 CLI…'
              : canLaunchDefault
                ? `新增 ${defaultUi.label} 分頁`
                : '沒有可用的 CLI'
          }
          onClick={() => void createSession(defaultProvider)}
          className="flex items-center gap-1.5 rounded-l-md px-2.5 py-1 text-xs font-medium text-txt-base transition-colors hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          <span className="h-2 w-2 rounded-full" style={{ background: defaultUi.color }} />
          <span>＋ 新增</span>
        </button>
        <button
          disabled={!providersLoaded || creating}
          title="選擇要啟動的 CLI"
          aria-label="選擇 CLI"
          onClick={() => setOpen((o) => !o)}
          className="rounded-r-md border-l border-line px-1.5 py-1 text-xs text-txt-dim transition-colors hover:bg-bg-hover hover:text-txt-base disabled:cursor-not-allowed disabled:opacity-40"
        >
          ▾
        </button>
      </div>

      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-20 mt-1.5 w-72 rounded-lg border border-line bg-bg-panel py-1.5 shadow-xl">
            {ORDER.map((id) => {
              const meta = providers.find((p) => p.id === id)
              const ui = PROVIDER_UI[id]
              const available = providersLoaded && (meta?.available ?? false)
              const resumable = RESUMABLE.includes(id) && available
              const pickable = PICKABLE.includes(id) && available
              const runtimeLabel = meta?.runtime === 'wsl' ? 'WSL' : meta?.runtime === 'windows' ? 'Windows' : null

              return (
                <div
                  key={id}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 transition-colors ${
                    available ? 'hover:bg-bg-hover' : 'opacity-35'
                  }`}
                >
                  <button
                    disabled={!available || creating}
                    title={available ? `啟動 ${ui.label}` : meta?.hint}
                    onClick={() => {
                      setOpen(false)
                      void createSession(id)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium text-txt-base disabled:cursor-not-allowed"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: ui.color }} />
                    <span className="truncate">{ui.label}</span>
                    {runtimeLabel && (
                      <span className="shrink-0 rounded bg-bg-elev px-1.5 py-0.5 text-[10px] font-normal text-txt-dim">
                        {runtimeLabel}
                      </span>
                    )}
                  </button>
                  {resumable && (
                    <button
                      disabled={creating}
                      title="繼續此資料夾上一次對話"
                      onClick={() => {
                        setOpen(false)
                        void continueSession(id)
                      }}
                      className="shrink-0 rounded border border-line bg-bg-base px-1.5 py-0.5 text-[10px] text-txt-dim hover:border-copilot/60 hover:text-txt-base"
                    >
                      續聊
                    </button>
                  )}
                  {pickable && (
                    <button
                      disabled={creating}
                      title="開啟 CLI 內建存檔挑選器"
                      onClick={() => {
                        setOpen(false)
                        void pickSession(id)
                      }}
                      className="shrink-0 rounded border border-line bg-bg-base px-1.5 py-0.5 text-[10px] text-txt-dim hover:border-copilot/60 hover:text-txt-base"
                    >
                      存檔
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
