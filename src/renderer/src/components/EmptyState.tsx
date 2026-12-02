import { useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'
import type { Provider } from '@shared/types'
import logoUrl from '../assets/baguette.png'

export function EmptyState(): JSX.Element {
  const { providers, providersLoaded, creating, createSession, openSetup } = useApp()

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-6 text-center">
      <img src={logoUrl} alt="" className="h-16 w-16 select-none" draggable={false} />
      <div>
        <h1 className="text-lg font-semibold">歡迎使用 baguette</h1>
        <p className="mt-1 text-sm text-txt-dim">選一個供應商開始你的第一個 CLI session</p>
      </div>
      <div className="flex gap-3">
        {(['claude', 'codex', 'copilot', 'antigravity', 'shell'] as Provider[]).map((id) => {
          const meta = providers.find((p) => p.id === id)
          const ui = PROVIDER_UI[id]
          // Detection is slow (it may probe WSL); don't claim "未偵測到" while
          // it is still running — see ProviderSwitch.
          const available = providersLoaded && (meta?.available ?? false)
          return (
            <button
              key={id}
              disabled={!available || creating}
              title={!providersLoaded ? '正在偵測已安裝的 CLI…' : available ? undefined : meta?.hint}
              onClick={() => void createSession(id)}
              className={`flex min-w-[120px] flex-col items-center gap-2 rounded-xl border px-5 py-4 transition-colors ${
                available && !creating
                  ? 'border-line bg-bg-panel hover:bg-bg-hover'
                  : 'cursor-not-allowed border-line/50 bg-bg-panel/40 opacity-50'
              }`}
            >
              <span className="h-3 w-3 rounded-full" style={{ background: ui.color }} />
              <span className="text-sm font-medium">{ui.label}</span>
              <span className="min-h-[16px] text-[11px] text-txt-dim">
                {!providersLoaded ? '偵測中…' : available ? '可用' : ''}
              </span>
            </button>
          )
        })}
      </div>
      <button
        onClick={openSetup}
        className="rounded-md border border-line px-3 py-1.5 text-xs text-txt-dim hover:bg-bg-hover hover:text-txt-base"
        title="檢查 Node.js／Git／AI CLI、登入、註冊 MCP"
      >
        初始化設定精靈
      </button>
    </div>
  )
}
