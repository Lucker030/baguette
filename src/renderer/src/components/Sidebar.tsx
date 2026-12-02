import { useCallback, useState } from 'react'
import { useApp } from '../store/sessions'
import type { SessionInfo } from '@shared/types'
import { PROVIDER_UI } from '../providerUi'
import { AccountSelect } from './sidebar/AccountSelect'
import { AddonNav } from './sidebar/AddonNav'
import { GroupHeader, type Bucket } from './sidebar/GroupHeader'
import { SessionRow } from './sidebar/SessionRow'
import { SessionContextMenu } from './sidebar/SessionContextMenu'
import logoUrl from '../assets/baguette.png'

type Pos = 'before' | 'after'

/** Providers whose restart resumes the conversation (see pty-manager's restart()). */
const RESUMABLE: SessionInfo['provider'][] = ['claude', 'codex', 'antigravity']

/**
 * What is being dragged. Tabs and groups share the same drop surfaces (a
 * group header takes both), so each handler checks the kind and ignores the
 * other: a tab dropped on a header files it there, a group dropped on a
 * header reorders groups, and a group never lands among tab rows.
 */
type Drag = { kind: 'session'; id: string } | { kind: 'group'; id: string } | null

export function Sidebar(): JSX.Element {
  const {
    sessions,
    activeId,
    view,
    settings,
    selectedGroupId,
    sessionGroupId,
    sessionName,
    collapsedGroups,
    sessionBusy,
    attention,
    sidebarWidth,
    setSidebarWidth,
    setActive,
    closeSession,
    renameSession,
    createSession,
    addGroup,
    renameGroup,
    setGroupAccount,
    removeGroup,
    clearGroup,
    clearAllSessions,
    selectGroup,
    moveSessionToGroup,
    reorderSession,
    reorderGroup,
    restartSession,
    toggleGroupCollapse,
    pushToast
  } = useApp()

  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newAccountId, setNewAccountId] = useState('default')
  const [drag, setDrag] = useState<Drag>(null)
  /** Group header under a dragged tab (drop = move into that group, at the end). */
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** Tab row under a dragged tab (drop = put it right before / after that row). */
  const [dropRow, setDropRow] = useState<{ id: string; pos: Pos } | null>(null)
  /** Group header under a dragged group (drop = reorder groups). */
  const [dropGroup, setDropGroup] = useState<{ id: string; pos: Pos } | null>(null)
  /** The open right-click menu: which tab, and where. */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  /** Per tab, bumped to ask its row to open the rename editor. */
  const [renameRequests, setRenameRequests] = useState<Record<string, number>>({})

  const endDrag = (): void => {
    setDrag(null)
    setDropTarget(null)
    setDropRow(null)
    setDropGroup(null)
  }
  const closeMenu = useCallback(() => setMenu(null), [])

  // Groups bind a Claude account, so only Claude's accounts are offered here.
  const accounts = (settings?.accounts ?? []).filter((a) => (a.provider ?? 'claude') === 'claude')

  const accountLabel = (accountId: string | undefined): string =>
    (accountId && accountId !== 'default' ? accounts.find((a) => a.id === accountId)?.label : null) ??
    '預設帳號'

  const currentAccount = accounts.find((a) => a.id === settings?.currentAccountId)?.label ?? '預設'

  // Stable per-provider display number based on original arrival order.
  const numberOf = new Map<string, number>()
  const counts: Record<string, number> = {}
  sessions.forEach((s) => {
    counts[s.provider] = (counts[s.provider] ?? 0) + 1
    numberOf.set(s.id, counts[s.provider])
  })

  const groups = settings?.groups ?? []
  const buckets: Bucket[] = groups.map((g) => ({
    id: g.id,
    name: g.name,
    removable: true,
    accountId: g.accountId
  }))

  const membersOf = (id: string | null): SessionInfo[] =>
    sessions.filter((s) => (sessionGroupId[s.id] ?? null) === id)
  const ungrouped = membersOf(null)

  const bucketKey = (id: string | null): string => id ?? '__ungrouped__'

  const renderSessionRow = (s: SessionInfo): JSX.Element => (
    <SessionRow
      key={s.id}
      session={s}
      defaultLabel={`${PROVIDER_UI[s.provider].label} #${numberOf.get(s.id)}`}
      customName={sessionName[s.id]}
      isActive={view === 'terminal' && s.id === activeId}
      busy={sessionBusy[s.id] ?? false}
      attention={s.id in attention}
      onSelect={() => setActive(s.id)}
      onRename={(name) => renameSession(s.id, name)}
      onClose={() => closeSession(s.id)}
      onRestart={() => void restartSession(s.id)}
      onDragStart={() => setDrag({ kind: 'session', id: s.id })}
      onDragEnd={endDrag}
      renameRequest={renameRequests[s.id]}
      onContextMenu={(e) => setMenu({ id: s.id, x: e.clientX, y: e.clientY })}
      dropPosition={drag?.kind === 'session' && drag.id !== s.id && dropRow?.id === s.id ? dropRow.pos : null}
      onDragOver={(e, pos) => {
        if (drag?.kind !== 'session' || drag.id === s.id) return
        e.preventDefault()
        // The row decides, not the group header it sits under.
        e.stopPropagation()
        setDropTarget(null)
        setDropRow((r) => (r?.id === s.id && r.pos === pos ? r : { id: s.id, pos }))
      }}
      onDragLeave={() => setDropRow((r) => (r?.id === s.id ? null : r))}
      onDrop={(e, pos) => {
        if (drag?.kind !== 'session') return
        e.preventDefault()
        e.stopPropagation()
        reorderSession(drag.id, s.id, pos)
        endDrag()
      }}
    />
  )

  const submitNew = async (): Promise<void> => {
    await addGroup(newName, newAccountId)
    setNewName('')
    setNewAccountId('default')
    setCreating(false)
  }

  // ---- resize: drag the right edge; saved once on release ----
  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidth
    const widthAt = (x: number): number => startW + (x - startX)
    const onMove = (ev: MouseEvent): void => void setSidebarWidth(widthAt(ev.clientX), false)
    const onUp = (ev: MouseEvent): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      void setSidebarWidth(widthAt(ev.clientX), true).catch((err: unknown) =>
        window.api.log('warn', `sidebar width not saved: ${(err as Error).message}`)
      )
    }
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const menuSession = menu ? sessions.find((s) => s.id === menu.id) : undefined

  return (
    <aside className="relative flex shrink-0 flex-col border-r border-line bg-bg-panel" style={{ width: sidebarWidth }}>
      <div className="flex items-center gap-2 px-4 py-3.5">
        <img src={logoUrl} alt="" className="h-7 w-7 select-none" draggable={false} />
        <div className="text-sm font-semibold tracking-wide">baguette</div>
      </div>

      <div className="flex items-center justify-between px-3 pb-1 pt-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-txt-dim">
          CLI Sessions
        </span>
        <div className="flex items-center gap-1">
          {sessions.length > 0 && (
            <button
              onClick={() => {
                if (window.confirm(`清空全部 ${sessions.length} 個 session？`)) clearAllSessions()
              }}
              title="清空所有 session"
              className="rounded px-1.5 py-0.5 text-[11px] text-txt-dim hover:bg-bg-elev hover:text-amber-300"
            >
              清空
            </button>
          )}
          <button
            onClick={() => {
              setNewAccountId(settings?.currentAccountId ?? 'default')
              setCreating((v) => !v)
            }}
            title="新增群組"
            className="rounded px-1.5 text-sm text-txt-dim hover:bg-bg-elev hover:text-txt-base"
          >
            ＋群組
          </button>
        </div>
      </div>

      {creating && (
        <div className="space-y-1 px-2 pb-1">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitNew()
              if (e.key === 'Escape') {
                setCreating(false)
                setNewName('')
              }
            }}
            placeholder="群組名稱，Enter 建立"
            className="w-full rounded-md border border-line bg-bg-base px-2 py-1 text-sm outline-none focus:border-copilot"
          />
          <AccountSelect
            value={newAccountId}
            accounts={accounts}
            onChange={setNewAccountId}
            prefix="身分："
            title="這個群組綁定的 Claude 帳號，裡面新開的 session 一律用這個身分"
            className="w-full rounded-md border border-line bg-bg-base px-2 py-1 text-xs text-txt-dim outline-none focus:border-copilot"
          />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2">
        {sessions.length === 0 && groups.length === 0 && (
          <div className="px-2 py-3 text-xs text-txt-dim">尚無 session，從上方新開一個 CLI。</div>
        )}

        {ungrouped.length > 0 && (
          <ul className="mb-1 space-y-0.5">{ungrouped.map(renderSessionRow)}</ul>
        )}

        <div className="space-y-1">
          {buckets.map((b) => {
            const members = membersOf(b.id)
            const collapsed = collapsedGroups[bucketKey(b.id)] ?? false

            return (
              <div key={bucketKey(b.id)}>
                <GroupHeader
                  bucket={b}
                  memberCount={members.length}
                  accounts={accounts}
                  collapsed={collapsed}
                  isSelected={selectedGroupId === b.id}
                  isDropTarget={drag?.kind === 'session' && dropTarget === bucketKey(b.id)}
                  accountLabel={accountLabel}
                  busyCount={members.filter((s) => sessionBusy[s.id] && s.status === 'running').length}
                  attentionCount={members.filter((s) => s.id in attention).length}
                  onToggleCollapse={() => toggleGroupCollapse(b.id)}
                  onSelect={() => selectGroup(b.id)}
                  onRename={(name) => b.id && void renameGroup(b.id, name)}
                  onSetAccount={(accountId) => b.id && void setGroupAccount(b.id, accountId)}
                  onClear={() => {
                    if (window.confirm(`清空群組「${b.name}」裡的 ${members.length} 個 session？`)) clearGroup(b.id)
                  }}
                  onRemove={() => b.id && void removeGroup(b.id)}
                  onAddSession={() => {
                    selectGroup(b.id)
                    void createSession('claude')
                  }}
                  onGroupDragStart={b.id ? () => setDrag({ kind: 'group', id: b.id! }) : undefined}
                  onGroupDragEnd={endDrag}
                  groupDropPosition={
                    drag?.kind === 'group' && b.id && drag.id !== b.id && dropGroup?.id === b.id ? dropGroup.pos : null
                  }
                  onDragOver={(e, pos) => {
                    if (drag?.kind === 'session') {
                      e.preventDefault()
                      setDropTarget(bucketKey(b.id))
                      setDropRow(null)
                    } else if (drag?.kind === 'group' && b.id && drag.id !== b.id) {
                      e.preventDefault()
                      setDropGroup((g) => (g?.id === b.id && g.pos === pos ? g : { id: b.id!, pos }))
                    }
                  }}
                  onDragLeave={() => {
                    setDropTarget((t) => (t === bucketKey(b.id) ? null : t))
                    setDropGroup((g) => (g?.id === b.id ? null : g))
                  }}
                  onDrop={(e, pos) => {
                    e.preventDefault()
                    if (drag?.kind === 'session') moveSessionToGroup(drag.id, b.id)
                    else if (drag?.kind === 'group' && b.id) {
                      void reorderGroup(drag.id, b.id, pos).catch((err: unknown) =>
                        pushToast(`無法調整群組順序：${(err as Error).message}`)
                      )
                    }
                    endDrag()
                  }}
                />

                {!collapsed && (
                  <ul className="mb-1 ml-2 space-y-0.5 border-l border-line pl-1.5">
                    {members.length === 0 && (
                      <li className="px-2 py-1 text-[11px] text-txt-dim">（空，拖 session 到此）</li>
                    )}
                    {members.map(renderSessionRow)}
                  </ul>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <AddonNav currentAccount={currentAccount} />

      {/* Resize handle on the right border. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="調整側欄寬度"
        title="拖曳調整側欄寬度"
        onMouseDown={startResize}
        onDoubleClick={() => void setSidebarWidth(240, true)}
        className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-copilot/30"
      />

      {menu && menuSession && (
        <SessionContextMenu
          x={menu.x}
          y={menu.y}
          groups={groups}
          currentGroupId={sessionGroupId[menuSession.id] ?? null}
          resumable={RESUMABLE.includes(menuSession.provider)}
          onDismiss={closeMenu}
          onRename={() => setRenameRequests((r) => ({ ...r, [menuSession.id]: (r[menuSession.id] ?? 0) + 1 }))}
          onRestart={() => void restartSession(menuSession.id)}
          onCopyCwd={() =>
            void window.api
              .writeClipboardText(menuSession.cwd)
              .then(() => pushToast('已複製工作目錄'))
              .catch((err: unknown) => pushToast(`無法複製：${(err as Error).message}`))
          }
          onOpenDir={() =>
            void window.api.openDir(menuSession.cwd).catch((err: unknown) => pushToast(`無法開啟資料夾：${(err as Error).message}`))
          }
          onMove={(groupId) => moveSessionToGroup(menuSession.id, groupId)}
          onCloseSession={() => closeSession(menuSession.id)}
        />
      )}
    </aside>
  )
}
