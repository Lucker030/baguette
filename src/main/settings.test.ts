import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Accounts now exist per CLI. The rules pinned here are the ones a mistake in
// would silently run a session under the wrong identity: an old settings file
// keeps meaning Claude, and one CLI's account is never handed to another CLI
// (a group's bound Claude account must not become Codex's CODEX_HOME).

let userData: string

vi.mock('electron', () => ({
  app: {
    getPath: () => userData,
    isPackaged: false,
    getAppPath: () => userData
  }
}))

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'bg-settings-'))
  vi.resetModules()
})

afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
})

describe('accounts per provider', () => {
  it('reads accounts saved before `provider` existed as Claude accounts', async () => {
    writeFileSync(
      join(userData, 'settings.json'),
      JSON.stringify({ accounts: [{ id: 'work', label: 'Work', configDir: 'C:\\acc\\work' }] })
    )
    const { getSettings, resolveClaudeConfigDir } = await import('./settings')
    expect(getSettings().accounts[0].provider).toBe('claude')
    expect(getSettings().currentAccounts).toEqual({})
    expect(resolveClaudeConfigDir('work')).toBe('C:\\acc\\work')
  })

  it("never resolves one CLI's account for another", async () => {
    const { addAccount, resolveAccountDir } = await import('./settings')
    const claude = addAccount('Work')
    const codex = addAccount('Work', 'codex')
    expect(codex.id).not.toBe(claude.id)
    expect(codex.configDir).toBe(join(userData, 'accounts', 'codex', codex.id))
    expect(resolveAccountDir('codex', claude.id)).toBeUndefined()
    expect(resolveAccountDir('claude', codex.id)).toBeUndefined()
    expect(resolveAccountDir('codex', codex.id)).toBe(codex.configDir)
    expect(resolveAccountDir('codex', 'default')).toBeUndefined()
  })

  it('keeps a current account per CLI and clears it when that account is removed', async () => {
    const { addAccount, setCurrentAccount, currentAccountFor, removeAccount } = await import('./settings')
    const codex = addAccount('Alt', 'codex')
    setCurrentAccount(codex.id, 'codex')
    expect(currentAccountFor('codex')).toBe(codex.id)
    expect(currentAccountFor('claude')).toBeNull()
    // Selecting it as Claude's current account is refused.
    setCurrentAccount(codex.id, 'claude')
    expect(currentAccountFor('claude')).toBeNull()
    removeAccount(codex.id)
    expect(currentAccountFor('codex')).toBeNull()
  })
})

describe('resolveAccountSelector', () => {
  it('reads default / 預設 / empty as the built-in account', async () => {
    const { resolveAccountSelector } = await import('./settings')
    for (const sel of ['default', 'DEFAULT', '預設', '預設帳號', '', '  ']) {
      expect(resolveAccountSelector('claude', sel)).toEqual({ id: null, label: '預設帳號' })
    }
  })

  it('matches an id exactly, or a label case-insensitively, of that CLI only', async () => {
    const { addAccount, resolveAccountSelector } = await import('./settings')
    const research = addAccount('科研')
    const personal = addAccount('Personal')
    const codex = addAccount('Personal', 'codex')
    expect(resolveAccountSelector('claude', research.id)).toEqual({ id: research.id, label: '科研' })
    expect(resolveAccountSelector('claude', '科研')).toEqual({ id: research.id, label: '科研' })
    expect(resolveAccountSelector('claude', 'personal')).toEqual({ id: personal.id, label: 'Personal' })
    expect(resolveAccountSelector('codex', 'PERSONAL')).toEqual({ id: codex.id, label: 'Personal' })
    expect(resolveAccountSelector('codex', '科研')).toBeNull()
    expect(resolveAccountSelector('copilot', 'nobody')).toBeNull()
  })
})

describe('listAccountsSummary', () => {
  it("lists each CLI's default plus its own accounts, marking the current one", async () => {
    const { addAccount, setCurrentAccount, listAccountsSummary } = await import('./settings')
    const work = addAccount('Work')
    const alt = addAccount('Alt', 'codex')
    setCurrentAccount(work.id, 'claude')
    const s = listAccountsSummary()
    expect(Object.keys(s).sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot'])
    expect(s.claude.current).toBe(work.id)
    expect(s.claude.accounts).toEqual([
      { id: 'default', label: '預設帳號', current: false },
      { id: work.id, label: 'Work', current: true }
    ])
    expect(s.codex.current).toBe('default')
    expect(s.codex.accounts.map((a) => a.id)).toEqual(['default', alt.id])
    expect(s.copilot.accounts).toEqual([{ id: 'default', label: '預設帳號', current: true }])
  })
})

describe('groups for the bridge', () => {
  it('creates, finds by id or name, edits and deletes', async () => {
    const { createGroup, findGroup, editGroup, deleteGroup, getSettings } = await import('./settings')
    const g = createGroup('  科研  專案 ', 'work')
    expect(g).toMatchObject({ name: '科研 專案', accountId: 'work' })
    expect(findGroup(g.id)).toEqual(g)
    expect(findGroup('科研 專案')?.id).toBe(g.id)
    expect(editGroup(g.id, { name: 'Lab' })).toMatchObject({ id: g.id, name: 'Lab', accountId: 'work' })
    expect(editGroup(g.id, { accountId: 'default' })?.accountId).toBe('default')
    expect(editGroup('nope', { name: 'x' })).toBeNull()
    expect(() => createGroup('   ')).toThrow()
    expect(deleteGroup(g.id)).toBe(true)
    expect(deleteGroup(g.id)).toBe(false)
    expect(getSettings().groups).toEqual([])
  })

  it('gives groups created in a burst distinct ids', async () => {
    const { createGroup } = await import('./settings')
    const ids = new Set([createGroup('a').id, createGroup('b').id, createGroup('c').id])
    expect(ids.size).toBe(3)
  })
})

describe('setupCompleted', () => {
  it('is false on a fresh install (no settings file)', async () => {
    const { getSettings } = await import('./settings')
    expect(getSettings().setupCompleted).toBe(false)
  })

  it('is true for a settings file written before it existed, so existing users are not interrupted', async () => {
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ defaultCwd: 'D:\\work', restoreTabs: true }))
    const { getSettings } = await import('./settings')
    expect(getSettings().setupCompleted).toBe(true)
  })

  it('keeps an explicit false (wizard not finished yet) and saves only booleans', async () => {
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ setupCompleted: false }))
    const { getSettings, updateSettings } = await import('./settings')
    expect(getSettings().setupCompleted).toBe(false)
    updateSettings({ setupCompleted: 'yes' as unknown as boolean })
    expect(getSettings().setupCompleted).toBe(false)
    updateSettings({ setupCompleted: true })
    expect(getSettings().setupCompleted).toBe(true)
  })

  it('does not greet a user whose settings file is unreadable', async () => {
    writeFileSync(join(userData, 'settings.json'), '{ not json')
    const { getSettings } = await import('./settings')
    expect(getSettings().setupCompleted).toBe(true)
  })
})

describe('sidebar', () => {
  it('defaults to 240px, expanded', async () => {
    const { getSettings } = await import('./settings')
    expect(getSettings().sidebarWidth).toBe(240)
    expect(getSettings().sidebarCollapsed).toBe(false)
  })

  it('clamps the width to 180..420, on load and on update', async () => {
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ sidebarWidth: 9999, sidebarCollapsed: 'yes' }))
    const { getSettings, updateSettings } = await import('./settings')
    expect(getSettings().sidebarWidth).toBe(420)
    expect(getSettings().sidebarCollapsed).toBe(false)
    expect(updateSettings({ sidebarWidth: 12 }).sidebarWidth).toBe(180)
    expect(updateSettings({ sidebarWidth: 300.6 }).sidebarWidth).toBe(301)
    expect(updateSettings({ sidebarWidth: NaN }).sidebarWidth).toBe(240)
    expect(updateSettings({ sidebarWidth: '300' as unknown as number }).sidebarWidth).toBe(240)
    expect(updateSettings({ sidebarCollapsed: true }).sidebarCollapsed).toBe(true)
  })
})

describe('autoApprove', () => {
  it('keeps only booleans for providers that have the switch', async () => {
    writeFileSync(
      join(userData, 'settings.json'),
      JSON.stringify({ autoApprove: { antigravity: true, claude: true, codex: 'yes' } })
    )
    const { getSettings } = await import('./settings')
    expect(getSettings().autoApprove).toEqual({ antigravity: true })
  })

  it('defaults to off and merges updates', async () => {
    const { getSettings, updateSettings } = await import('./settings')
    expect(getSettings().autoApprove).toEqual({})
    updateSettings({ autoApprove: { antigravity: true } })
    expect(getSettings().autoApprove).toEqual({ antigravity: true })
    updateSettings({ autoApprove: { claude: true } })
    expect(getSettings().autoApprove).toEqual({ antigravity: true })
    updateSettings({ autoApprove: { antigravity: false } })
    expect(getSettings().autoApprove).toEqual({ antigravity: false })
  })
})

describe('lanInterface / linkEnabled', () => {
  it('default to automatic and off', async () => {
    const { getSettings } = await import('./settings')
    expect(getSettings().lanInterface).toBe('')
    expect(getSettings().linkEnabled).toBe(false)
  })

  it('accept only a real IPv4 address, never 0.0.0.0', async () => {
    const { getSettings, updateSettings } = await import('./settings')
    updateSettings({ lanInterface: '192.168.0.121' })
    expect(getSettings().lanInterface).toBe('192.168.0.121')
    for (const bad of ['0.0.0.0', '999.1.1.1', 'eth0', '1.2.3', '::1']) {
      updateSettings({ lanInterface: bad })
      expect(getSettings().lanInterface).toBe('')
    }
    updateSettings({ linkEnabled: 'yes' as unknown as boolean })
    expect(getSettings().linkEnabled).toBe(false)
    updateSettings({ linkEnabled: true })
    expect(getSettings().linkEnabled).toBe(true)
  })
})
