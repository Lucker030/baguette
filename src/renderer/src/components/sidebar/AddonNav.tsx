import { useApp } from '../../store/sessions'

type View = ReturnType<typeof useApp.getState>['view']

interface NavItem {
  view: View
  icon: string
  label: string
}

/**
 * The secondary nav block plus the settings row. Purely a view switcher —
 * adding a library screen is one entry in `ITEMS` rather than another
 * copy-pasted button.
 *
 * This list is expected to grow, so it gets its own capped scroll region:
 * without one, more entries would squeeze the session list above it down to
 * nothing and eventually push 設定 off the bottom of the sidebar.
 */
const ITEMS: NavItem[] = [
  { view: 'skills', icon: '◈', label: 'Skills 庫' },
  { view: 'schedules', icon: '◷', label: '排程工作' },
  { view: 'devices', icon: '⇄', label: '內網裝置' }
]

export function AddonNav({ currentAccount }: { currentAccount: string }): JSX.Element {
  const { view, setView } = useApp()
  const updateAvailable = useApp((s) => s.update?.latestVersion ?? null)

  const rowClass = (active: boolean): string =>
    `flex w-full items-center gap-2 rounded-md border-l-2 px-2 py-2 text-left text-sm transition-colors ${
      active
        ? 'border-copilot bg-bg-elev text-txt-base font-medium'
        : 'border-transparent text-txt-dim hover:bg-bg-elev hover:text-txt-base'
    }`

  return (
    <>
      <div className="flex min-h-0 shrink-0 flex-col border-t border-line" style={{ maxHeight: '45%' }}>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
          {ITEMS.map((item) => (
            <button
              key={item.view}
              onClick={() => setView(item.view)}
              className={rowClass(view === item.view)}
            >
              <span className="w-4 shrink-0 text-center text-xs opacity-80">{item.icon}</span>
              <span className="flex-1 truncate">{item.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Pinned: 設定 must stay reachable no matter how long the list gets.
          Shows the current Claude account as a badge, since account
          management now lives inside 設定 rather than its own nav entry. */}
      <div className="shrink-0 border-t border-line px-2 py-2">
        <button
          onClick={() => setView('settings')}
          className={rowClass(view === 'settings')}
          title="設定"
        >
          <span className="w-4 shrink-0 text-center text-xs opacity-80">⚙</span>
          <span className="flex-1 truncate text-left">設定</span>
          {updateAvailable && (
            <span
              className="shrink-0 rounded bg-copilot/20 px-1.5 text-[10px] font-medium text-copilot"
              title={`有新版本 ${updateAvailable}`}
            >
              新版本
            </span>
          )}
          <span className="max-w-[88px] shrink-0 truncate text-[11px] text-txt-dim" title={currentAccount}>
            {currentAccount}
          </span>
        </button>
      </div>
    </>
  )
}
