import { useEffect } from 'react'
import { useApp } from './store/sessions'
import { PROVIDER_UI } from './providerUi'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { StatusBar } from './components/StatusBar'
import { TerminalView } from './components/TerminalView'
import { SkillsLibrary } from './components/SkillsLibrary'
import { SchedulesPanel } from './components/SchedulesPanel'
import { SettingsPanel } from './components/SettingsPanel'
import { DevicesPanel } from './components/DevicesPanel'
import { EmptyState } from './components/EmptyState'
import { ToastStack } from './components/ToastStack'
import { SetupWizard } from './components/SetupWizard'
import { CommandPalette } from './components/CommandPalette'
import { ErrorBoundary } from './components/ErrorBoundary'
import { matchShortcut } from './shortcuts'
import { TERMINAL_FONT_SIZE_DEFAULT } from '@shared/types'

export default function App(): JSX.Element {
  const {
    init,
    sessions,
    activeId,
    view,
    loginUrls,
    dismissLoginUrl,
    pushToast,
    sessionName,
    clearAttention,
    restartSession,
    setupOpen,
    paletteOpen,
    sidebarCollapsed,
    settings,
    backgroundImageUrl
  } = useApp()

  useEffect(() => {
    void init()
  }, [init])

  // Renderer-side IPC calls (window.api.*) mostly fire-and-forget from button
  // handlers with no local try/catch; without this, a rejected call fails
  // silently and the button just looks like it did nothing.
  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent): void => {
      const reason = e.reason as { message?: string; stack?: string } | string | undefined
      const message =
        (typeof reason === 'string' ? reason : reason?.message) || '發生未預期的錯誤，請再試一次。'
      pushToast(message)
      window.api.log('error', `unhandledrejection: ${typeof reason === 'string' ? reason : reason?.stack ?? message}`)
    }
    const onError = (e: ErrorEvent): void => {
      window.api.log('error', `window.onerror: ${e.error?.stack ?? e.message}`)
    }
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('error', onError)
    return () => {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('error', onError)
    }
  }, [pushToast])

  // A baguette-link device asks to pair: its code is shown in 內網裝置.
  useEffect(
    () =>
      window.api.onLinkPairRequest((r) => {
        useApp.getState().setView('devices')
        pushToast(`${r.deviceName} 請求配對（配對碼 ${r.code}）`)
      }),
    [pushToast]
  )

  // Coming back to the window means the active tab has been seen.
  useEffect(() => {
    const onFocus = (): void => {
      const s = useApp.getState()
      if (s.view === 'terminal' && s.activeId) clearAttention(s.activeId)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [clearAttention])

  // App-wide shortcuts (see shortcuts.ts for the table). Registered in the
  // capture phase on window so they win over xterm's own keydown handling —
  // stopping propagation here means the terminal's textarea never sees the
  // key, so Ctrl+Tab cannot also type a tab into the CLI. Copy is the one
  // exception: only TerminalView can read the selection, so it handles that
  // itself and we let it through.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const hit = matchShortcut(e)
      if (!hit || hit.id === 'copy') return
      const s = useApp.getState()
      // Search only makes sense over a terminal; leave other inputs alone.
      if (hit.id === 'search' && s.view !== 'terminal') return
      e.preventDefault()
      e.stopPropagation()
      switch (hit.id) {
        case 'newSession':
          void s.newSession('claude')
          break
        case 'closeSession':
          s.closeActiveSession()
          break
        case 'nextSession':
          s.activateRelative(1)
          break
        case 'prevSession':
          s.activateRelative(-1)
          break
        case 'nthSession':
          if (hit.n) s.activateNth(hit.n)
          break
        case 'search':
          s.requestSearch()
          break
        case 'zoomIn':
          void s.setTerminalFontSize(s.terminalFontSize + 1)
          break
        case 'zoomOut':
          void s.setTerminalFontSize(s.terminalFontSize - 1)
          break
        case 'zoomReset':
          void s.setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT)
          break
        case 'settings':
          s.setView('settings')
          break
        case 'toggleSidebar':
          void s.toggleSidebar()
          break
        case 'commandPalette':
          s.setPaletteOpen(!s.paletteOpen)
          break
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // A file dropped anywhere except a terminal would otherwise make the window
  // navigate to it, replacing the app with the file's contents and losing
  // every open tab. Terminals call preventDefault themselves and handle it.
  useEffect(() => {
    const swallow = (e: DragEvent): void => e.preventDefault()
    window.addEventListener('dragover', swallow)
    window.addEventListener('drop', swallow)
    return () => {
      window.removeEventListener('dragover', swallow)
      window.removeEventListener('drop', swallow)
    }
  }, [])

  return (
    <ErrorBoundary label="baguette" fullscreen>
    <div className="flex h-full w-full bg-bg-base text-txt-base">
      {!sidebarCollapsed && (
        <ErrorBoundary label="側欄">
          <Sidebar />
        </ErrorBoundary>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <ErrorBoundary label="工具列">
          <TopBar />
        </ErrorBoundary>
        <div className="relative min-h-0 flex-1 overflow-hidden bg-[#0a0e14]">
          {backgroundImageUrl && view === 'terminal' && (
            <>
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 bg-cover bg-center"
                style={{
                  backgroundImage: `url("${backgroundImageUrl}")`,
                  opacity: settings?.backgroundOpacity ?? 0.25,
                  filter: settings?.backgroundBlur ? `blur(${settings.backgroundBlur}px)` : undefined,
                  transform: settings?.backgroundBlur ? 'scale(1.04)' : undefined
                }}
              />
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[#0a0e14]/55" />
            </>
          )}
          {/* Every terminal stays mounted to preserve its scrollback; only the
              active one is shown. */}
          {sessions.map((s) => {
            const loginUrl = loginUrls[s.id]
            const visible = view === 'terminal' && s.id === activeId
            return (
              <div
                key={s.id}
                className="absolute inset-0 flex flex-col"
                style={{ display: visible ? 'flex' : 'none' }}
              >
                {s.authState === 'needsLogin' && s.status === 'running' && (
                  <div className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
                    <span className="text-amber-200">
                      這個分頁的登入已失效。在任何一個分頁完成 /login 後，這裡會自動用原本的對話重啟，不用每個分頁各登一次。
                    </span>
                    <button
                      onClick={() => window.api.writeSession(s.id, '/login\r')}
                      className="rounded border border-amber-500/50 px-2 py-1 text-amber-100 hover:bg-amber-500/20"
                    >
                      在這裡登入
                    </button>
                    <button
                      onClick={() => void restartSession(s.id)}
                      title="已經在別的分頁登入過了？直接用新憑證重啟這個分頁"
                      className="rounded border border-line px-2 py-1 text-txt-dim hover:bg-bg-base hover:text-txt-base"
                    >
                      現在重啟
                    </button>
                  </div>
                )}
                {loginUrl && (
                  <div className="flex items-center gap-2 border-b border-copilot/40 bg-bg-hover px-3 py-2 text-xs">
                    <span className="text-txt-base">已偵測到登入連結，瀏覽器應已自動開啟。</span>
                    <button
                      onClick={() => window.open(loginUrl, '_blank')}
                      className="rounded border border-line px-2 py-1 text-txt-dim hover:bg-bg-base hover:text-txt-base"
                    >
                      重新開啟
                    </button>
                    <button
                      onClick={() => void navigator.clipboard.writeText(loginUrl)}
                      className="rounded border border-line px-2 py-1 text-txt-dim hover:bg-bg-base hover:text-txt-base"
                    >
                      複製連結
                    </button>
                    <button
                      onClick={() => dismissLoginUrl(s.id)}
                      className="ml-auto rounded px-2 py-1 text-txt-dim hover:bg-bg-base hover:text-txt-base"
                    >
                      ✕
                    </button>
                  </div>
                )}
                {s.status === 'error' ? (
                  <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                    <div className="max-w-md rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
                      {s.message ?? '啟動失敗'}
                    </div>
                  </div>
                ) : (
                  <div className="min-h-0 flex-1">
                    <ErrorBoundary label={sessionName[s.id] ?? PROVIDER_UI[s.provider].label}>
                      <TerminalView id={s.id} active={visible} />
                    </ErrorBoundary>
                  </div>
                )}
              </div>
            )
          })}

          {view === 'terminal' && sessions.length === 0 && <EmptyState />}

          {/* Each library screen sits in its own boundary so a crash in one
              leaves the terminals — and the way back to them — untouched. */}
          {view === 'skills' && (
            <div className="absolute inset-0 bg-bg-base">
              <ErrorBoundary label="Skills 庫">
                <SkillsLibrary />
              </ErrorBoundary>
            </div>
          )}

          {view === 'schedules' && (
            <div className="absolute inset-0 bg-bg-base">
              <ErrorBoundary label="排程工作">
                <SchedulesPanel />
              </ErrorBoundary>
            </div>
          )}

          {view === 'settings' && (
            <div className="absolute inset-0 bg-bg-base">
              <ErrorBoundary label="設定">
                <SettingsPanel />
              </ErrorBoundary>
            </div>
          )}

          {view === 'devices' && (
            <div className="absolute inset-0 bg-bg-base">
              <ErrorBoundary label="內網裝置">
                <DevicesPanel />
              </ErrorBoundary>
            </div>
          )}

          <ToastStack />
        </div>
        <StatusBar />
      </div>
      {setupOpen && (
        <ErrorBoundary label="初始化設定精靈">
          <SetupWizard />
        </ErrorBoundary>
      )}
      {paletteOpen && (
        <ErrorBoundary label="快速命令列">
          <CommandPalette />
        </ErrorBoundary>
      )}
    </div>
    </ErrorBoundary>
  )
}
