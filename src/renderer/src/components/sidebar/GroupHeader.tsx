import { useState } from 'react'
import type { Account } from '@shared/types'
import { AccountSelect } from './AccountSelect'

export interface Bucket {
  id: string | null
  name: string
  removable: boolean
  /** Bound Claude account id ('default' or an Account.id); null for 未分組. */
  accountId: string | null
}

interface GroupHeaderProps {
  bucket: Bucket
  memberCount: number
  accounts: Account[]
  collapsed: boolean
  isSelected: boolean
  isDropTarget: boolean
  accountLabel: (accountId: string | undefined) => string
  onToggleCollapse: () => void
  onSelect: () => void
  onRename: (name: string) => void
  onSetAccount: (accountId: string) => void
  onClear?: () => void
  onRemove: () => void
  onAddSession: () => void
  /** `pos`: which half of the header the pointer is over (used when a group is dragged). */
  onDragOver: (e: React.DragEvent, pos: 'before' | 'after') => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent, pos: 'before' | 'after') => void
  /** Tabs in it producing output right now (shown while collapsed). */
  busyCount?: number
  /** Tabs in it waiting for the user (shown while collapsed). */
  attentionCount?: number
  /** A real group can be dragged to reorder groups; 未分組 can't. */
  onGroupDragStart?: () => void
  onGroupDragEnd?: () => void
  /** Insertion line while another group is dragged over this one. */
  groupDropPosition?: 'before' | 'after' | null
}

/** Upper half → before, lower half → after. */
function halfOf(e: React.DragEvent): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

/**
 * The group (bucket) header row: collapse toggle, name, member count, bound
 * account badge, and the hover actions. Doubles as the drop target for
 * dragging a session into this group. Rename editing is local state.
 */
export function GroupHeader({
  bucket,
  memberCount,
  accounts,
  collapsed,
  isSelected,
  isDropTarget,
  accountLabel,
  onToggleCollapse,
  onSelect,
  onRename,
  onSetAccount,
  onClear,
  onRemove,
  onAddSession,
  onDragOver,
  onDragLeave,
  onDrop,
  busyCount = 0,
  attentionCount = 0,
  onGroupDragStart,
  onGroupDragEnd,
  groupDropPosition = null
}: GroupHeaderProps): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const draggable = bucket.id !== null && !editing && !!onGroupDragStart

  return (
    <div
      draggable={draggable}
      onDragStart={
        draggable
          ? (e) => {
              e.dataTransfer.effectAllowed = 'move'
              onGroupDragStart?.()
            }
          : undefined
      }
      onDragEnd={draggable ? onGroupDragEnd : undefined}
      onDragOver={(e) => onDragOver(e, halfOf(e))}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, halfOf(e))}
      className={`group flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider transition-colors ${
        isSelected ? 'text-txt-base' : 'text-txt-dim'
      } ${isDropTarget ? 'bg-copilot/20 ring-1 ring-copilot/50' : 'hover:bg-bg-elev'} ${
        groupDropPosition === 'before'
          ? 'rounded-t-none border-t-2 border-copilot'
          : groupDropPosition === 'after'
            ? 'rounded-b-none border-b-2 border-copilot'
            : 'border-y-2 border-transparent'
      } ${draggable ? 'cursor-grab' : ''}`}
    >
      <button
        onClick={onToggleCollapse}
        className="shrink-0 px-0.5 text-txt-dim hover:text-txt-base"
        title={collapsed ? '展開' : '收合'}
      >
        {collapsed ? '▸' : '▾'}
      </button>

      {editing ? (
        <>
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                onRename(draft)
                setEditing(false)
              }
              if (e.key === 'Escape') setEditing(false)
            }}
            className="min-w-0 flex-1 rounded border border-line bg-bg-base px-1 py-0.5 text-xs normal-case tracking-normal outline-none focus:border-copilot"
          />
          <AccountSelect
            value={bucket.accountId ?? 'default'}
            accounts={accounts}
            onChange={onSetAccount}
            onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
            title="這個群組綁定的 Claude 帳號"
            className="shrink-0 rounded border border-line bg-bg-base px-1 py-0.5 text-[10px] normal-case tracking-normal text-txt-dim outline-none focus:border-copilot"
          />
          <button
            onClick={() => setEditing(false)}
            className="shrink-0 rounded px-1 text-txt-dim hover:text-txt-base"
            title="完成"
          >
            ✓
          </button>
        </>
      ) : (
        <button
          onClick={onSelect}
          className="min-w-0 flex-1 truncate text-left"
          title="點一下跳到此群組的 session"
        >
          {bucket.name}
          <span className="ml-1.5 inline-flex items-center rounded-full bg-bg-elev px-1.5 py-0 text-[10px] font-medium tabular-nums text-txt-dim">
            {memberCount}
          </span>
          {/* Collapsed, the tabs can't speak for themselves: say that some
              are working and how many are waiting for the user. */}
          {collapsed && busyCount > 0 && (
            <span
              className="ml-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-copilot align-middle"
              title={`${busyCount} 個分頁執行中`}
              aria-label={`${busyCount} 個分頁執行中`}
            />
          )}
          {collapsed && attentionCount > 0 && (
            <span
              className="ml-1.5 rounded-full bg-amber-400 px-1.5 text-[9px] font-bold normal-case tracking-normal text-black"
              title={`${attentionCount} 個分頁在等你`}
            >
              {attentionCount}
            </span>
          )}
          {bucket.id && (
            <span className="ml-1.5 rounded bg-bg-elev px-1 py-0.5 text-[9px] normal-case tracking-normal text-txt-dim">
              {accountLabel(bucket.accountId ?? undefined)}
            </span>
          )}
        </button>
      )}

      {!editing && (
        <span
          onClick={(e) => {
            e.stopPropagation()
            onAddSession()
          }}
          className="hidden shrink-0 cursor-pointer rounded px-1 text-txt-dim hover:text-txt-base group-hover:block"
          title="在這個群組新增一個 Claude session"
        >
          ＋
        </span>
      )}
      {!editing && onClear && memberCount > 0 && (
        <span
          onClick={(e) => {
            e.stopPropagation()
            onClear()
          }}
          className="hidden shrink-0 cursor-pointer rounded px-1 text-[10px] font-normal normal-case tracking-normal text-txt-dim hover:text-amber-300 group-hover:block"
          title="清空此群組內所有 session"
        >
          清空
        </span>
      )}
      {bucket.removable && !editing && (
        <>
          {/* 未分組 has no name of its own to change. */}
          {bucket.id !== null && (
            <span
              onClick={() => {
                setDraft(bucket.name)
                setEditing(true)
              }}
              className="hidden shrink-0 cursor-pointer rounded px-1 text-txt-dim hover:text-txt-base group-hover:block"
              title="改名"
            >
              ✎
            </span>
          )}
          <span
            onClick={onRemove}
            className="hidden shrink-0 cursor-pointer rounded px-1 text-txt-dim hover:text-red-400 group-hover:block"
            title={bucket.id === null ? '移除未分組（session 移至第一個群組）' : '刪除群組（session 移至其他群組）'}
          >
            ✕
          </span>
        </>
      )}
    </div>
  )
}
