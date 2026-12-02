import '../../test-utils/jsdom-env'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '@shared/types'
import { SessionRow } from './SessionRow'

// SessionRow carries the sidebar behaviour that is easiest to break silently
// during a refactor: double-click-to-rename, the close button not also
// selecting the tab, and the exited/error affordances.

// Vitest runs without `globals`, so testing-library's auto-cleanup never
// registers itself — unmount explicitly or renders pile up in one document.
afterEach(cleanup)

const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 's1',
  provider: 'claude',
  cwd: 'C:\\work',
  status: 'running',
  ...over
})

function renderRow(over: Partial<Parameters<typeof SessionRow>[0]> = {}) {
  const props = {
    session: session(),
    defaultLabel: 'Claude #1',
    isActive: false,
    onSelect: vi.fn(),
    onRename: vi.fn(),
    onClose: vi.fn(),
    onRestart: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
    ...over
  }
  render(<SessionRow {...props} />)
  return props
}

describe('SessionRow', () => {
  it('falls back to the default label', () => {
    renderRow()
    expect(screen.getByText('Claude #1')).toBeDefined()
  })

  it('prefers a custom name when one is set', () => {
    renderRow({ customName: 'my tab' })
    expect(screen.getByText('my tab')).toBeDefined()
  })

  it('selects on click', () => {
    const props = renderRow()
    fireEvent.click(screen.getByTitle('點兩下改名'))
    expect(props.onSelect).toHaveBeenCalledOnce()
  })

  it('closes without also selecting, so closing a background tab cannot steal focus', () => {
    const props = renderRow()
    fireEvent.click(screen.getByTitle('關閉'))

    expect(props.onClose).toHaveBeenCalledOnce()
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('commits a rename on Enter, seeded with the current label', () => {
    const props = renderRow({ customName: 'old name' })
    fireEvent.doubleClick(screen.getByTitle('點兩下改名'))

    const input = screen.getByDisplayValue('old name')
    fireEvent.change(input, { target: { value: 'new name' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(props.onRename).toHaveBeenCalledWith('new name')
  })

  it('abandons a rename on Escape', () => {
    const props = renderRow({ customName: 'keep me' })
    fireEvent.doubleClick(screen.getByTitle('點兩下改名'))

    const input = screen.getByDisplayValue('keep me')
    fireEvent.change(input, { target: { value: 'discarded' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(props.onRename).not.toHaveBeenCalled()
    expect(screen.getByText('keep me')).toBeDefined()
  })

  it('marks an exited session', () => {
    renderRow({ session: session({ status: 'exited' }) })
    expect(screen.getByText(/已結束/)).toBeDefined()
  })

  it('marks an errored session', () => {
    renderRow({ session: session({ status: 'error' }) })
    expect(screen.getByText(/錯誤/)).toBeDefined()
  })
})

describe('SessionRow restart button', () => {
  const restartButton = (): HTMLElement => screen.getByText('↻')

  it('only shows on hover while the tab runs', () => {
    renderRow()
    expect(restartButton().className).toContain('hidden')
    expect(restartButton().className).toContain('group-hover:block')
  })

  it.each([
    ['exited', session({ status: 'exited' })],
    ['errored', session({ status: 'error' })],
    ['signed out', session({ status: 'running', authState: 'needsLogin' })]
  ])('stays visible and highlighted on an %s tab', (_label, s) => {
    renderRow({ session: s })
    const cls = restartButton().className.split(/\s+/)
    expect(cls).not.toContain('hidden')
    expect(cls).toContain('text-copilot')
  })

  it('restarts without also selecting the tab', () => {
    const props = renderRow({ session: session({ status: 'exited' }) })
    fireEvent.click(restartButton())
    expect(props.onRestart).toHaveBeenCalledOnce()
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('says it resumes for CLIs that pick the conversation back up, restarts otherwise', () => {
    renderRow({ session: session({ provider: 'codex' }) })
    expect(screen.getByTitle('接續重啟這個 session')).toBeDefined()
    cleanup()
    renderRow({ session: session({ provider: 'shell' }) })
    expect(screen.getByTitle('重新啟動這個 session')).toBeDefined()
  })
})

describe('SessionRow drag-and-drop', () => {
  it('draws the insertion line where the dragged tab would land', () => {
    const { container } = render(
      <SessionRow
        session={session()}
        defaultLabel="Claude #1"
        isActive={false}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onDragStart={vi.fn()}
        onDragEnd={vi.fn()}
        dropPosition="before"
      />
    )
    expect(container.querySelector('li')?.className).toContain('border-t-2 border-copilot')
  })

  it('reports before / after from which half of the row the pointer is over', () => {
    const onDrop = vi.fn()
    renderRow({ onDrop })
    const li = screen.getByText('Claude #1').closest('li')!
    li.getBoundingClientRect = () => ({ top: 100, height: 20, bottom: 120, left: 0, right: 0, width: 0, x: 0, y: 100, toJSON: () => ({}) })
    // jsdom has no DragEvent, so a clientY passed to fireEvent.drop is lost.
    const dropAt = (y: number): void => {
      const ev = createEvent.drop(li)
      Object.defineProperty(ev, 'clientY', { value: y })
      fireEvent(li, ev)
    }
    dropAt(105)
    dropAt(115)
    expect(onDrop.mock.calls.map((c) => c[1])).toEqual(['before', 'after'])
  })
})
