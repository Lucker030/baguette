import { useApp } from '../store/sessions'

const STATUS_MAP: Record<string, [string, string]> = {
  running: ['#3fb950', '執行中'],
  starting: ['#d29922', '啟動中'],
  exited: ['#7d8590', '已結束'],
  error: ['#f85149', '錯誤']
}

export function StatusBar(): JSX.Element | null {
  const { sessions, activeId, view, providers, terminalSize, terminalFontSize, pushToast } = useApp()
  if (view !== 'terminal') return null
  const active = sessions.find((s) => s.id === activeId)
  if (!active) return null

  const [dotColor, statusLabel] = STATUS_MAP[active.status] ?? ['#7d8590', active.status]
  const meta = providers.find((p) => p.id === active.provider)
  const runtimeLabel = meta?.runtime === 'wsl' ? 'WSL' : 'Windows'

  const copyCwd = (): void => {
    if (!active.cwd) return
    void window.api.writeClipboardText?.(active.cwd)
    pushToast('已複製工作目錄')
  }

  return (
    <footer className="flex h-[26px] shrink-0 items-center justify-between gap-4 border-t border-line bg-bg-panel px-3 text-[11px] text-txt-dim">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex shrink-0 items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: dotColor }} />
          {statusLabel}
        </span>
        <span className="shrink-0 rounded bg-bg-elev px-1.5 py-0.5 text-[10px] text-txt-dim">
          {runtimeLabel}
        </span>
        <span className="shrink-0 truncate max-w-[160px]" title="目前模型">
          {active.model || '預設模型'}
        </span>
        {active.readOnly && (
          <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
            唯讀
          </span>
        )}
        {active.cwd && (
          <button
            onClick={copyCwd}
            title={`點擊複製：${active.cwd}`}
            className="min-w-0 truncate text-left hover:text-txt-base"
          >
            {active.cwd}
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3 font-mono tabular-nums">
        {terminalSize && (
          <span>
            {terminalSize.cols} × {terminalSize.rows}
          </span>
        )}
        <span>{terminalFontSize}px</span>
      </div>
    </footer>
  )
}
