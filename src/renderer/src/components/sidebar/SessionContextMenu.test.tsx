import '../../test-utils/jsdom-env'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '@shared/types'
import { SessionContextMenu } from './SessionContextMenu'
import { SessionRow } from './SessionRow'

afterEach(cleanup)

function renderMenu(over: Partial<Parameters<typeof SessionContextMenu>[0]> = {}) {
  const props = {
    x: 10,
    y: 20,
    groups: [
      { id: 'g1', name: '科研', accountId: 'default' },
      { id: 'g2', name: 'Play', accountId: 'default' }
    ],
    currentGroupId: 'g1' as string | null,
    resumable: true,
    onDismiss: vi.fn(),
    onRename: vi.fn(),
    onRestart: vi.fn(),
    onCopyCwd: vi.fn(),
    onOpenDir: vi.fn(),
    onMove: vi.fn(),
    onCloseSession: vi.fn(),
    ...over
  }
  render(<SessionContextMenu {...props} />)
  return props
}

describe('SessionContextMenu', () => {
  it('offers every action, and runs one then closes', () => {
    const p = renderMenu()
    for (const label of ['改名', '接續重啟', '複製工作目錄', '在檔案總管開啟目錄', '關閉 session']) {
      expect(screen.getByText(label)).toBeDefined()
    }
    fireEvent.click(screen.getByText('在檔案總管開啟目錄'))
    expect(p.onOpenDir).toHaveBeenCalledOnce()
    expect(p.onDismiss).toHaveBeenCalledOnce()
  })

  it('says 重新啟動 for a CLI that does not resume', () => {
    renderMenu({ resumable: false })
    expect(screen.getByText('重新啟動')).toBeDefined()
  })

  it('lists every group plus 未分組, with the current one checked and disabled', () => {
    const p = renderMenu()
    const here = screen.getByText(/科研/).closest('button')!
    expect(here.textContent).toContain('✓')
    expect(here.disabled).toBe(true)
    fireEvent.click(screen.getByText('未分組'))
    fireEvent.click(screen.getByText('Play'))
    expect(vi.mocked(p.onMove).mock.calls).toEqual([[null], ['g2']])
  })

  it('closes on Escape and on a click elsewhere, but not on a click inside', () => {
    const p = renderMenu()
    fireEvent.mouseDown(screen.getByRole('menu'))
    expect(p.onDismiss).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.mouseDown(document.body)
    expect(p.onDismiss).toHaveBeenCalledTimes(2)
  })

  it('stays inside the window near the bottom-right corner', () => {
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 300 })
    try {
      renderMenu({ x: window.innerWidth - 10, y: window.innerHeight - 10 })
      const style = screen.getByRole('menu').style
      expect(parseInt(style.left)).toBe(window.innerWidth - 200 - 4)
      expect(parseInt(style.top)).toBe(window.innerHeight - 300 - 4)
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
    }
  })
})

describe('SessionRow and the context menu', () => {
  const session: SessionInfo = { id: 's1', provider: 'claude', cwd: 'C:\\w', status: 'running' }
  const base = {
    session,
    defaultLabel: 'Claude #1',
    isActive: false,
    onSelect: vi.fn(),
    onRename: vi.fn(),
    onClose: vi.fn(),
    onRestart: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn()
  }

  it('asks for the menu on right-click, at the pointer, without selecting the tab', () => {
    const onContextMenu = vi.fn()
    const onSelect = vi.fn()
    render(<SessionRow {...base} onSelect={onSelect} onContextMenu={onContextMenu} />)
    fireEvent.contextMenu(screen.getByTitle('點兩下改名'), { clientX: 33, clientY: 44 })
    expect(onContextMenu).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('opens the inline editor when 改名 bumps renameRequest, not on mount', () => {
    const { rerender } = render(<SessionRow {...base} customName="old" renameRequest={3} />)
    expect(screen.queryByDisplayValue('old')).toBeNull()
    rerender(<SessionRow {...base} customName="old" renameRequest={4} />)
    expect(screen.getByDisplayValue('old')).toBeDefined()
  })
})
