import '../test-utils/jsdom-env'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AppSettings, ProviderMeta, SessionInfo } from '@shared/types'
import { useApp } from '../store/sessions'
import { CommandPalette, buildPaletteItems, filterPaletteItems } from './CommandPalette'

afterEach(cleanup)

const sessions: SessionInfo[] = [
  { id: 's1', provider: 'claude', cwd: 'D:\\research', status: 'running' },
  { id: 's2', provider: 'codex', cwd: 'D:\\game', status: 'running' }
]

const settings = {
  groups: [{ id: 'g1', name: '科研', accountId: 'default' }],
  accounts: [{ id: 'work', label: 'Work', provider: 'claude', configDir: 'C:\\a' }],
  currentAccountId: null,
  currentAccounts: {}
} as unknown as AppSettings

const provider = (id: ProviderMeta['id'], available: boolean): ProviderMeta => ({
  id,
  label: id,
  available,
  wslAvailable: false,
  pref: 'auto'
})

let spies: Record<string, ReturnType<typeof vi.fn>>

beforeEach(() => {
  spies = {
    setActive: vi.fn(),
    createSession: vi.fn(async () => sessions[0]),
    setView: vi.fn(),
    openSetup: vi.fn(),
    toggleSidebar: vi.fn(async () => {}),
    selectGroup: vi.fn(),
    setCurrentAccount: vi.fn(async () => {}),
    setPaletteOpen: vi.fn()
  }
  useApp.setState({
    sessions,
    settings,
    sessionGroupId: { s1: 'g1', s2: null },
    sessionName: { s1: '論文' },
    providers: [
      provider('claude', true),
      provider('codex', true),
      provider('copilot', false),
      provider('antigravity', true),
      provider('shell', true)
    ],
    sidebarCollapsed: false,
    paletteOpen: true,
    ...spies
  } as never)
})

describe('buildPaletteItems', () => {
  it('lists tabs with their group and cwd, then actions, groups and accounts', () => {
    const items = buildPaletteItems(useApp.getState())
    const tab = items.find((i) => i.id === 'tab:s1')!
    expect(tab).toMatchObject({ section: '分頁', label: '論文', detail: '科研 · D:\\research' })
    expect(items.find((i) => i.id === 'tab:s2')?.detail).toBe('未分組 · D:\\game')
    expect(items[0].section).toBe('分頁')
    // A CLI that isn't installed is not offered.
    expect(items.some((i) => i.id === 'new:copilot')).toBe(false)
    expect(items.some((i) => i.id === 'new:shell')).toBe(true)
    for (const id of ['view:settings', 'view:devices', 'view:skills', 'setup', 'sidebar', 'group:g1', 'group:']) {
      expect(items.some((i) => i.id === id)).toBe(true)
    }
    // The current account (default) isn't offered as a switch.
    expect(items.some((i) => i.id === 'account:claude:default')).toBe(false)
    expect(items.some((i) => i.id === 'account:claude:work')).toBe(true)
  })

  it('runs the right store action for each kind', () => {
    const items = buildPaletteItems(useApp.getState())
    items.find((i) => i.id === 'tab:s2')!.run()
    items.find((i) => i.id === 'new:codex')!.run()
    items.find((i) => i.id === 'group:g1')!.run()
    items.find((i) => i.id === 'account:claude:work')!.run()
    items.find((i) => i.id === 'setup')!.run()
    expect(spies.setActive).toHaveBeenCalledWith('s2')
    expect(spies.createSession).toHaveBeenCalledWith('codex')
    expect(spies.selectGroup).toHaveBeenCalledWith('g1')
    expect(spies.setCurrentAccount).toHaveBeenCalledWith('work', 'claude')
    expect(spies.openSetup).toHaveBeenCalled()
  })
})

describe('filterPaletteItems', () => {
  it('matches every word anywhere in label, detail or keywords, any case', () => {
    const items = buildPaletteItems(useApp.getState())
    expect(filterPaletteItems(items, 'RESEARCH').map((i) => i.id)).toEqual(['tab:s1'])
    expect(filterPaletteItems(items, '新開 codex').map((i) => i.id)).toEqual(['new:codex'])
    expect(filterPaletteItems(items, 'settings').map((i) => i.id)).toEqual(['view:settings'])
    expect(filterPaletteItems(items, '  ')).toHaveLength(items.length)
    expect(filterPaletteItems(items, 'nothing-like-this')).toEqual([])
  })
})

describe('CommandPalette', () => {
  it('filters as you type and runs the highlighted item on Enter', () => {
    render(<CommandPalette />)
    const input = screen.getByLabelText('搜尋')
    fireEvent.change(input, { target: { value: 'game' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(spies.setPaletteOpen).toHaveBeenCalledWith(false)
    expect(spies.setActive).toHaveBeenCalledWith('s2')
  })

  it('moves the highlight with the arrow keys, wrapping around', () => {
    render(<CommandPalette />)
    const input = screen.getByLabelText('搜尋')
    const selected = (): string | null =>
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent ?? null
    expect(selected()).toContain('論文')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(selected()).toContain('Codex')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    const options = screen.getAllByRole('option')
    expect(options[options.length - 1].getAttribute('aria-selected')).toBe('true')
  })

  it('closes on Escape without running anything', () => {
    render(<CommandPalette />)
    fireEvent.keyDown(screen.getByLabelText('搜尋'), { key: 'Escape' })
    expect(spies.setPaletteOpen).toHaveBeenCalledWith(false)
    expect(spies.setActive).not.toHaveBeenCalled()
  })
})
