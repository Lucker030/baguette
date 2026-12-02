import { useEffect, useMemo, useRef, useState } from 'react'
import type { Provider } from '@shared/types'
import { ACCOUNT_PROVIDERS } from '@shared/types'
import { sessionLabel, useApp } from '../store/sessions'
import { PROVIDER_UI } from '../providerUi'

// Ctrl+K: one box to jump to any tab or group, start a CLI, open a screen or
// switch a CLI's current account — typed rather than clicked.

export type PaletteSection = '分頁' | '動作' | '群組' | '帳號'

export interface PaletteItem {
  id: string
  section: PaletteSection
  label: string
  /** Second line: group and cwd for a tab, a hint for an action. */
  detail?: string
  /** Provider dot for tabs and new-tab actions. */
  color?: string
  /** Extra words the filter matches (provider ids, English names). */
  keywords?: string
  run: () => void
}

type State = ReturnType<typeof useApp.getState>

const NEW_TAB: Provider[] = ['claude', 'codex', 'copilot', 'antigravity', 'shell']

/** Everything the palette offers, in display order (tabs first). */
export function buildPaletteItems(s: State): PaletteItem[] {
  const groups = s.settings?.groups ?? []
  const groupName = (id: string | null | undefined): string => groups.find((g) => g.id === id)?.name ?? '未分組'
  const items: PaletteItem[] = []

  for (const x of s.sessions) {
    items.push({
      id: `tab:${x.id}`,
      section: '分頁',
      label: sessionLabel(s, x.id),
      detail: `${groupName(s.sessionGroupId[x.id])} · ${x.cwd}`,
      color: PROVIDER_UI[x.provider].color,
      keywords: x.provider,
      run: () => s.setActive(x.id)
    })
  }

  for (const p of NEW_TAB) {
    const meta = s.providers.find((m) => m.id === p)
    // Offered only when it can start; an absent CLI belongs to the wizard.
    if (meta && !meta.available) continue
    items.push({
      id: `new:${p}`,
      section: '動作',
      label: `新開 ${PROVIDER_UI[p].label}`,
      color: PROVIDER_UI[p].color,
      keywords: `new ${p}`,
      run: () => void s.createSession(p)
    })
  }
  items.push(
    { id: 'view:settings', section: '動作', label: '開啟設定', keywords: 'settings', run: () => s.setView('settings') },
    { id: 'view:schedules', section: '動作', label: '排程工作', keywords: 'schedule cron timer', run: () => s.setView('schedules') },
    { id: 'view:devices', section: '動作', label: '內網裝置', keywords: 'devices lan', run: () => s.setView('devices') },
    { id: 'view:skills', section: '動作', label: 'Skills 庫', keywords: 'skills', run: () => s.setView('skills') },
    { id: 'setup', section: '動作', label: '初始化設定精靈', keywords: 'setup wizard', run: () => s.openSetup() },
    {
      id: 'sidebar',
      section: '動作',
      label: s.sidebarCollapsed ? '展開側欄' : '收合側欄',
      detail: 'Ctrl+B',
      keywords: 'sidebar',
      run: () => void s.toggleSidebar()
    }
  )

  for (const g of [{ id: null as string | null, name: '未分組' }, ...groups]) {
    items.push({
      id: `group:${g.id ?? ''}`,
      section: '群組',
      label: g.name,
      detail: `${s.sessions.filter((x) => (s.sessionGroupId[x.id] ?? null) === g.id).length} 個分頁`,
      keywords: 'group',
      run: () => s.selectGroup(g.id)
    })
  }

  const accounts = s.settings?.accounts ?? []
  for (const p of ACCOUNT_PROVIDERS) {
    const current = p === 'claude' ? (s.settings?.currentAccountId ?? null) : (s.settings?.currentAccounts?.[p] ?? null)
    const options = [{ id: null as string | null, label: '預設帳號' }, ...accounts.filter((a) => a.provider === p)]
    for (const a of options) {
      if (a.id === current) continue
      items.push({
        id: `account:${p}:${a.id ?? 'default'}`,
        section: '帳號',
        label: `${PROVIDER_UI[p].label} 目前帳號 → ${a.label}`,
        detail: '新開的分頁使用這個帳號',
        color: PROVIDER_UI[p].color,
        keywords: `account ${p}`,
        run: () => void s.setCurrentAccount(a.id, p)
      })
    }
  }
  return items
}

/** Items whose text contains every space-separated word of `query` (any case). */
export function filterPaletteItems(items: PaletteItem[], query: string): PaletteItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return items
  return items.filter((it) => {
    const text = `${it.section} ${it.label} ${it.detail ?? ''} ${it.keywords ?? ''}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
}

export function CommandPalette(): JSX.Element {
  const state = useApp()
  const { setPaletteOpen, pushToast } = state
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)

  const items = useMemo(() => filterPaletteItems(buildPaletteItems(state), query), [state, query])
  const at = Math.min(index, Math.max(0, items.length - 1))

  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${at}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [at])

  const close = (): void => setPaletteOpen(false)
  const choose = (it: PaletteItem | undefined): void => {
    if (!it) return
    close()
    try {
      it.run()
    } catch (e) {
      pushToast((e as Error).message)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh]" onMouseDown={close}>
      <div
        role="dialog"
        aria-label="快速命令列"
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-xl overflow-hidden rounded-xl border border-line bg-bg-panel shadow-2xl"
      >
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setIndex((i) => (items.length ? (Math.min(i, items.length - 1) + 1) % items.length : 0))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex((i) => (items.length ? (Math.min(i, items.length - 1) - 1 + items.length) % items.length : 0))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              choose(items[at])
            } else if (e.key === 'Escape') {
              e.preventDefault()
              close()
            }
          }}
          placeholder="搜尋分頁、群組、動作、帳號…"
          aria-label="搜尋"
          className="w-full border-b border-line bg-transparent px-4 py-3 text-sm outline-none"
        />
        <ul ref={listRef} role="listbox" className="max-h-[50vh] overflow-y-auto py-1">
          {items.length === 0 && <li className="px-4 py-3 text-xs text-txt-dim">沒有符合的項目</li>}
          {items.map((it, i) => (
            <li
              key={it.id}
              data-index={i}
              role="option"
              aria-selected={i === at}
              onMouseMove={() => i !== at && setIndex(i)}
              onClick={() => choose(it)}
              className={`flex cursor-pointer items-center gap-3 px-4 py-1.5 ${i === at ? 'bg-bg-hover' : ''}`}
            >
              <span className="w-8 shrink-0 text-[10px] text-txt-dim">{it.section}</span>
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: it.color ?? 'transparent' }}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{it.label}</span>
                {it.detail && <span className="block truncate text-[11px] text-txt-dim">{it.detail}</span>}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
