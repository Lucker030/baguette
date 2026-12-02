import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionGroup } from '@shared/types'

export interface SessionMenuActions {
  onRename: () => void
  onRestart: () => void
  onCopyCwd: () => void
  onOpenDir: () => void
  onMove: (groupId: string | null) => void
  onCloseSession: () => void
}

interface SessionContextMenuProps extends SessionMenuActions {
  /** Where the right-click happened (viewport px); the menu is clamped inside the window. */
  x: number
  y: number
  groups: SessionGroup[]
  /** The tab's current group (null = 未分組), shown checked and not clickable. */
  currentGroupId: string | null
  /** Resumes rather than restarts (claude / codex / agy). */
  resumable: boolean
  /** Close the menu (click-away, Escape, after any item). */
  onDismiss: () => void
}

const ITEM = 'block w-full px-3 py-1.5 text-left text-xs text-txt-base hover:bg-bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent'
const MARGIN = 4

/**
 * A tab's right-click menu. Rendered `fixed` at the pointer, then moved back
 * inside the window if it would spill over an edge (a tab low in the
 * sidebar opens it near the bottom).
 */
export function SessionContextMenu(props: SessionContextMenuProps): JSX.Element {
  const { x, y, groups, currentGroupId, resumable, onDismiss } = props
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    setPos({
      left: Math.max(MARGIN, Math.min(x, window.innerWidth - w - MARGIN)),
      top: Math.max(MARGIN, Math.min(y, window.innerHeight - h - MARGIN))
    })
  }, [x, y])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onDismiss()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onDismiss()
      }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onDismiss)
    window.addEventListener('resize', onDismiss)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onDismiss)
      window.removeEventListener('resize', onDismiss)
    }
  }, [onDismiss])

  /** Run an item, then close the menu. */
  const run = (fn: () => void) => () => {
    onDismiss()
    fn()
  }

  const targets: { id: string | null; name: string }[] = [{ id: null, name: '未分組' }, ...groups]

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="分頁選單"
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 w-52 rounded-lg border border-line bg-bg-panel py-1 shadow-xl"
      style={{ left: pos.left, top: pos.top }}
    >
      <button role="menuitem" className={ITEM} onClick={run(props.onRename)}>
        改名
      </button>
      <button role="menuitem" className={ITEM} onClick={run(props.onRestart)}>
        {resumable ? '接續重啟' : '重新啟動'}
      </button>
      <button role="menuitem" className={ITEM} onClick={run(props.onCopyCwd)}>
        複製工作目錄
      </button>
      <button role="menuitem" className={ITEM} onClick={run(props.onOpenDir)}>
        在檔案總管開啟目錄
      </button>
      <div className="my-1 border-t border-line" />
      <div className="px-3 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wider text-txt-dim">移動到群組</div>
      <div className="max-h-48 overflow-y-auto">
        {targets.map((g) => {
          const here = g.id === currentGroupId
          return (
            <button
              key={g.id ?? '__ungrouped__'}
              role="menuitem"
              disabled={here}
              className={`${ITEM} pl-5`}
              onClick={run(() => props.onMove(g.id))}
            >
              {here ? '✓ ' : ''}
              {g.name}
            </button>
          )
        })}
      </div>
      <div className="my-1 border-t border-line" />
      <button role="menuitem" className={`${ITEM} text-red-400`} onClick={run(props.onCloseSession)}>
        關閉 session
      </button>
    </div>
  )
}
