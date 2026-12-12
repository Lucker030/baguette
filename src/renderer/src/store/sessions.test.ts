import '../test-utils/jsdom-env'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, SessionInfo } from '@shared/types'
import type { useApp as UseApp } from './sessions'

// The store owns the rule that decides which Claude identity a new tab runs
// under. Getting it wrong silently runs work under the wrong account, which is
// invisible until it has already happened — so it is pinned down here.

let store: typeof UseApp
let created: Parameters<Window['api']['createSession']>[0][]
let savedSnapshots: Parameters<Window['api']['saveSessionSnapshot']>[0][]
let killed: string[]
let seq: number
let bridgeOpen: ((req: Parameters<Parameters<Window['api']['onBridgeOpenTab']>[0]>[0]) => void) | null
let bridgeDeleteGroup: ((p: { id: string }) => void) | null
let settingsChanged: ((s: AppSettings) => void) | null
let bridgeResults: { reqId: string; id?: string; error?: string }[]
let groupSyncs: [string, string | null][]

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    defaultCwd: 'C:\\default',
    accounts: [
      { id: 'work', label: 'Work', provider: 'claude', configDir: 'C:\\acc\\work' },
      { id: 'personal', label: 'Personal', provider: 'claude', configDir: 'C:\\acc\\personal' }
    ],
    currentAccountId: null,
    currentAccounts: {},
    groups: [],
    restoreTabs: false,
    closeToTray: true,
    notifyOnAttention: true,
    agentBridge: true,
    autoApprove: {},
    lanEnabled: false,
    lanDeviceName: '',
    lanInterface: '',
    linkEnabled: false,
    terminalFontSize: 13,
    checkUpdatesOnLaunch: true,
    runtimePrefs: {},
    setupCompleted: true,
    sidebarWidth: 240,
    sidebarCollapsed: false,
    ...overrides
  }
}

/** Minimal window.api double — only the surface the store actually touches. */
function installApi(appSettings: AppSettings, snapshot?: { tabs: unknown[]; activeIndex: number }): void {
  created = []
  savedSnapshots = []
  killed = []
  seq = 0
  bridgeOpen = null
  bridgeDeleteGroup = null
  settingsChanged = null
  bridgeResults = []
  groupSyncs = []

  const api = {
    listProviders: vi.fn(async () => []),
    getSettings: vi.fn(async () => appSettings),
    updateSettings: vi.fn(async (patch: Partial<AppSettings>) => ({ ...appSettings, ...patch })),
    createSession: vi.fn(async (opts: Parameters<Window['api']['createSession']>[0]) => {
      created.push(opts)
      const info: SessionInfo = {
        id: `s${++seq}`,
        provider: opts.provider,
        cwd: opts.cwd ?? appSettings.defaultCwd,
        status: 'running',
        // Mirrors pty-manager.ts, which echoes the flag back on the info.
        ...(opts.readOnly ? { readOnly: true } : {})
      }
      return info
    }),
    killSession: vi.fn((id: string) => void killed.push(id)),
    saveSessionSnapshot: vi.fn(async (snap: Parameters<Window['api']['saveSessionSnapshot']>[0]) => {
      savedSnapshots.push(snap)
    }),
    getSessionSnapshot: vi.fn(async () => snapshot ?? { tabs: [], activeIndex: 0 }),
    runScript: vi.fn(async () => null),
    onStatus: vi.fn(() => () => {}),
    onExit: vi.fn(() => () => {}),
    onLoginUrl: vi.fn(() => () => {}),
    onData: vi.fn(() => () => {}),
    onBridgeOpenTab: vi.fn((cb: NonNullable<typeof bridgeOpen>) => {
      bridgeOpen = cb
      return () => {}
    }),
    onBridgeDeleteGroup: vi.fn((cb: NonNullable<typeof bridgeDeleteGroup>) => {
      bridgeDeleteGroup = cb
      return () => {}
    }),
    onSettingsChanged: vi.fn((cb: NonNullable<typeof settingsChanged>) => {
      settingsChanged = cb
      return () => {}
    }),
    bridgeOpenTabResult: vi.fn((r: { reqId: string; id?: string; error?: string }) => void bridgeResults.push(r)),
    syncSessionGroup: vi.fn((id: string, groupId: string | null) => void groupSyncs.push([id, groupId]))
  }

  // Cast: the double intentionally implements only the used subset.
  ;(window as unknown as { api: unknown }).api = api
}

async function loadStore(appSettings = settings(), snapshot?: { tabs: unknown[]; activeIndex: number }) {
  installApi(appSettings, snapshot)
  vi.resetModules()
  store = (await import('./sessions')).useApp
  await store.getState().init()
  return store
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('account resolution for a new session', () => {
  it("uses the selected group's bound account, not the globally current one", async () => {
    await loadStore(
      settings({
        currentAccountId: 'personal',
        groups: [{ id: 'g1', name: 'Work stuff', accountId: 'work' }]
      })
    )

    store.getState().selectGroup('g1')
    await store.getState().createSession('claude')

    expect(created[0].accountId).toBe('work')
  })

  it('lets an explicitly passed account beat the group binding', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'G', accountId: 'work' }] }))

    store.getState().selectGroup('g1')
    await store.getState().createSession('claude', { accountId: 'personal' })

    expect(created[0].accountId).toBe('personal')
  })

  it('passes no account when the session lands outside any group', async () => {
    await loadStore(settings({ currentAccountId: 'personal' }))

    await store.getState().createSession('claude')

    // Left undefined so the main process resolves the current account itself.
    expect(created[0].accountId).toBeUndefined()
  })

  it('honors an explicit groupId over the selected group (the restore path)', async () => {
    await loadStore(
      settings({
        groups: [
          { id: 'g1', name: 'One', accountId: 'work' },
          { id: 'g2', name: 'Two', accountId: 'personal' }
        ]
      })
    )

    store.getState().selectGroup('g1')
    await store.getState().createSession('claude', { groupId: 'g2' })

    expect(created[0].accountId).toBe('personal')
    const { sessions, sessionGroupId } = store.getState()
    expect(sessionGroupId[sessions[0].id]).toBe('g2')
  })
})

describe('launch mode', () => {
  it('maps the new/continue/pick wrappers onto the right launch kind', async () => {
    await loadStore()
    const s = store.getState()

    await s.newSession('claude')
    await s.continueSession('claude')
    await s.pickSession('claude')

    expect(created.map((c) => c.launch?.kind)).toEqual(['new', 'continue', 'pick'])
  })
})

describe('closeSession', () => {
  it('kills the pty and clears every per-session map', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'G', accountId: 'work' }] }))
    store.getState().selectGroup('g1')
    await store.getState().createSession('claude', { name: 'my tab' })

    const id = store.getState().sessions[0].id
    store.getState().closeSession(id)

    const s = store.getState()
    expect(killed).toEqual([id])
    expect(s.sessions).toHaveLength(0)
    expect(s.activeId).toBeNull()
    expect(s.sessionGroupId[id]).toBeUndefined()
    expect(s.sessionName[id]).toBeUndefined()
    expect(s.sessionAccountId[id]).toBeUndefined()
    expect(Object.values(s.groupLastActive)).not.toContain(id)
  })

  it('falls back to the last remaining tab when the active one closes', async () => {
    await loadStore()
    await store.getState().createSession('claude')
    await store.getState().createSession('claude')

    const [first, second] = store.getState().sessions
    store.getState().setActive(second.id)
    store.getState().closeSession(second.id)

    expect(store.getState().activeId).toBe(first.id)
  })
})

describe('persistSnapshot', () => {
  it('persists only the resumable claude/codex tabs', async () => {
    await loadStore()
    const s = store.getState()
    await s.createSession('claude')
    await s.createSession('shell')
    await s.createSession('codex')

    const last = savedSnapshots[savedSnapshots.length - 1]
    expect(last.tabs.map((t) => t.provider)).toEqual(['claude', 'codex'])
  })

  it('leaves out read-only agent-bridge tabs', async () => {
    await loadStore()
    const s = store.getState()
    await s.createSession('claude', { name: 'mine' })
    await s.createSession('antigravity', { name: 'helper', readOnly: true })

    // Restored, the bridge tab would come back writable and uncontrolled.
    const last = savedSnapshots[savedSnapshots.length - 1]
    expect(last.tabs.map((t) => t.name)).toEqual(['mine'])
  })

  it('does not write snapshots while tabs are being restored', async () => {
    await loadStore(settings({ restoreTabs: true }), {
      tabs: [
        { provider: 'claude', cwd: 'C:\\a', groupId: null },
        { provider: 'claude', cwd: 'C:\\b', groupId: null }
      ],
      activeIndex: 1
    })

    // Two tabs replayed, but only the single post-restore write is persisted.
    expect(created).toHaveLength(2)
    expect(savedSnapshots).toHaveLength(1)
    expect(created.every((c) => c.launch?.kind === 'continue')).toBe(true)
  })
})

describe('toasts', () => {
  it('adds and dismisses a toast by id', async () => {
    await loadStore()
    store.getState().pushToast('boom')

    const [toast] = store.getState().toasts
    expect(toast.message).toBe('boom')

    store.getState().dismissToast(toast.id)
    expect(store.getState().toasts).toHaveLength(0)
  })

  it('auto-dismisses after the timeout', async () => {
    vi.useFakeTimers()
    try {
      await loadStore()
      store.getState().pushToast('temporary')
      expect(store.getState().toasts).toHaveLength(1)

      vi.advanceTimersByTime(6000)
      expect(store.getState().toasts).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('groups', () => {
  const twoGroups = (): AppSettings =>
    settings({
      groups: [
        { id: 'g1', name: 'One', accountId: 'work' },
        { id: 'g2', name: 'Two', accountId: 'personal' }
      ]
    })

  it('starts in the first group when there are groups', async () => {
    await loadStore(twoGroups())
    expect(store.getState().selectedGroupId).toBe('g1')
    await store.getState().createSession('claude')
    expect(store.getState().sessionGroupId[store.getState().sessions[0].id]).toBe('g1')
  })

  it('reassigns orphaned sessions to 未分組 when the last group is removed', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'G', accountId: 'work' }] }))
    store.getState().selectGroup('g1')
    await store.getState().createSession('claude')
    const id = store.getState().sessions[0].id

    await store.getState().removeGroup('g1')

    expect(store.getState().sessionGroupId[id]).toBeNull()
    expect(store.getState().selectedGroupId).toBeNull()
  })

  it('moves orphaned sessions to the first remaining group, not back to 未分組', async () => {
    await loadStore(twoGroups())
    store.getState().selectGroup('g1')
    await store.getState().createSession('claude')
    const id = store.getState().sessions[0].id
    const before = savedSnapshots.length

    await store.getState().removeGroup('g1')

    const s = store.getState()
    expect(s.sessionGroupId[id]).toBe('g2')
    expect(s.selectedGroupId).toBe('g2')
    expect(s.settings?.groups.map((g) => g.id)).toEqual(['g2'])
    expect(savedSnapshots.length).toBeGreaterThan(before)
    expect(savedSnapshots[savedSnapshots.length - 1].tabs[0].groupId).toBe('g2')
    expect(groupSyncs).toContainEqual([id, 'g2'])
  })

  it('re-files tabs on bridge:deleteGroup without writing stale groups back via updateSettings', async () => {
    await loadStore(twoGroups())
    store.getState().selectGroup('g1')
    await store.getState().createSession('claude')
    const id = store.getState().sessions[0].id
    const updateCalls = vi.mocked(window.api.updateSettings).mock.calls.length

    // Main deletes g1, pushes updated settings (including a newer g3), then emits bridge:deleteGroup.
    settingsChanged!(
      settings({
        groups: [
          { id: 'g2', name: 'Two', accountId: 'personal' },
          { id: 'g3', name: 'Three', accountId: 'work' }
        ]
      })
    )
    bridgeDeleteGroup!({ id: 'g1' })

    const s = store.getState()
    expect(vi.mocked(window.api.updateSettings).mock.calls.length).toBe(updateCalls)
    expect(s.sessionGroupId[id]).toBe('g2')
    expect(s.selectedGroupId).toBe('g2')
    expect(s.settings?.groups.map((g) => g.id)).toEqual(['g2', 'g3'])
    expect(groupSyncs).toContainEqual([id, 'g2'])
  })

  it('removeUngrouped files every ungrouped tab under the first group', async () => {
    await loadStore(twoGroups())
    await store.getState().createSession('claude', { groupId: null })
    await store.getState().createSession('codex', { groupId: null })
    await store.getState().createSession('claude', { groupId: 'g2' })
    store.getState().selectGroup(null)

    store.getState().removeUngrouped()

    const s = store.getState()
    expect(s.sessions.map((x) => s.sessionGroupId[x.id])).toEqual(['g1', 'g1', 'g2'])
    expect(s.selectedGroupId).toBe('g1')
    expect(s.collapsedGroups.g1).toBe(false)
    expect('' in s.collapsedGroups).toBe(false)
    const last = savedSnapshots[savedSnapshots.length - 1]
    expect(last.tabs.map((t) => t.groupId)).toEqual(['g1', 'g1', 'g2'])
  })

  it('removeUngrouped does nothing without a group to move into', async () => {
    await loadStore()
    await store.getState().createSession('claude')
    const id = store.getState().sessions[0].id
    store.getState().removeUngrouped()
    expect(store.getState().sessionGroupId[id]).toBeNull()
  })

  it('jumps to a group\'s last active session when selected', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'G', accountId: 'work' }] }))
    store.getState().selectGroup('g1')
    await store.getState().createSession('claude')
    const inGroup = store.getState().sessions[0].id

    store.getState().selectGroup(null)
    await store.getState().createSession('claude')

    store.getState().selectGroup('g1')
    expect(store.getState().activeId).toBe(inGroup)
  })
})

describe('reorderSession', () => {
  it('moves a tab before or after another and persists the new order', async () => {
    await loadStore()
    await store.getState().createSession('claude', { name: 'a' })
    await store.getState().createSession('claude', { name: 'b' })
    await store.getState().createSession('claude', { name: 'c' })
    const [a, b, c] = store.getState().sessions.map((x) => x.id)

    store.getState().reorderSession(c, a, 'before')
    expect(store.getState().sessions.map((x) => x.id)).toEqual([c, a, b])
    expect(savedSnapshots[savedSnapshots.length - 1].tabs.map((t) => t.name)).toEqual(['c', 'a', 'b'])

    store.getState().reorderSession(c, b, 'after')
    expect(store.getState().sessions.map((x) => x.id)).toEqual([a, b, c])
  })

  it("takes the target's group and expands it", async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'G', accountId: 'work' }] }))
    await store.getState().createSession('claude', { groupId: null })
    await store.getState().createSession('claude', { groupId: 'g1' })
    const [loose, filed] = store.getState().sessions.map((x) => x.id)
    store.getState().toggleGroupCollapse('g1')

    store.getState().reorderSession(loose, filed, 'after')

    expect(store.getState().sessionGroupId[loose]).toBe('g1')
    expect(store.getState().collapsedGroups.g1).toBe(false)
    expect(groupSyncs).toContainEqual([loose, 'g1'])
  })

  it('ignores a drop on itself or on a tab that is gone', async () => {
    await loadStore()
    await store.getState().createSession('claude')
    await store.getState().createSession('claude')
    const order = store.getState().sessions.map((x) => x.id)
    const saves = savedSnapshots.length
    store.getState().reorderSession(order[0], order[0], 'after')
    store.getState().reorderSession(order[0], 'nope', 'after')
    expect(store.getState().sessions.map((x) => x.id)).toEqual(order)
    expect(savedSnapshots.length).toBe(saves)
  })
})

describe('applyStatus and the conversation id', () => {
  it('drops a saved Claude id once main clears it, even with the account unchanged', async () => {
    await loadStore()
    const info = await store.getState().createSession('claude', { accountId: 'work' })
    store.getState().applyStatus({ ...info, accountId: 'work', claudeSessionId: 'conv-1' })
    expect(store.getState().sessionClaudeId[info.id]).toBe('conv-1')
    expect(savedSnapshots[savedSnapshots.length - 1].tabs[0].claudeSessionId).toBe('conv-1')

    const saves = savedSnapshots.length
    store.getState().applyStatus({ ...info, accountId: 'work' })

    expect(store.getState().sessionClaudeId[info.id]).toBeUndefined()
    expect(savedSnapshots.length).toBeGreaterThan(saves)
    expect(savedSnapshots[savedSnapshots.length - 1].tabs[0].claudeSessionId).toBeUndefined()
  })

  it('leaves the id alone on an ordinary status update that never had one', async () => {
    await loadStore()
    const info = await store.getState().createSession('claude')
    const saves = savedSnapshots.length
    store.getState().applyStatus({ ...info, status: 'exited' })
    expect(savedSnapshots.length).toBe(saves)
  })
})

describe('reorderGroup', () => {
  const three = (): AppSettings =>
    settings({
      groups: [
        { id: 'a', name: 'A', accountId: 'default' },
        { id: 'b', name: 'B', accountId: 'default' },
        { id: 'c', name: 'C', accountId: 'default' }
      ]
    })

  it('moves a group before or after another and saves the order', async () => {
    await loadStore(three())
    await store.getState().reorderGroup('c', 'a', 'before')
    expect(store.getState().settings?.groups.map((g) => g.id)).toEqual(['c', 'a', 'b'])
    expect(window.api.updateSettings).toHaveBeenLastCalledWith({
      groups: [
        { id: 'c', name: 'C', accountId: 'default' },
        { id: 'a', name: 'A', accountId: 'default' },
        { id: 'b', name: 'B', accountId: 'default' }
      ]
    })
    await store.getState().reorderGroup('c', 'b', 'after')
    expect(store.getState().settings?.groups.map((g) => g.id)).toEqual(['a', 'b', 'c'])
  })

  it('does nothing for a drop on itself or an unknown group', async () => {
    await loadStore(three())
    const calls = vi.mocked(window.api.updateSettings).mock.calls.length
    await store.getState().reorderGroup('a', 'a', 'after')
    await store.getState().reorderGroup('a', 'zzz', 'after')
    expect(vi.mocked(window.api.updateSettings).mock.calls.length).toBe(calls)
  })
})

describe('setup wizard', () => {
  it('opens on a fresh install and stays closed for a set-up one', async () => {
    await loadStore(settings({ setupCompleted: false }))
    expect(store.getState().setupOpen).toBe(true)
    await loadStore(settings({ setupCompleted: true }))
    expect(store.getState().setupOpen).toBe(false)
  })

  it('closing it (略過 or 完成) marks setup as done', async () => {
    await loadStore(settings({ setupCompleted: false }))
    await store.getState().closeSetup()
    expect(store.getState().setupOpen).toBe(false)
    expect(window.api.updateSettings).toHaveBeenCalledWith({ setupCompleted: true })
    expect(store.getState().settings?.setupCompleted).toBe(true)
  })

  it('also opens when detection finished and found no AI CLI at all', async () => {
    const { noAiCli } = await import('./sessions')
    const p = (id: 'claude' | 'codex' | 'copilot' | 'antigravity', available: boolean, wsl: boolean | null) => ({
      id,
      label: id,
      available,
      wslAvailable: wsl,
      pref: 'auto' as const
    })
    const none = (['claude', 'codex', 'copilot', 'antigravity'] as const).map((id) => p(id, false, false))
    expect(noAiCli(none)).toBe(true)
    // WSL not answered yet: not a verdict.
    expect(noAiCli(none.map((x) => ({ ...x, wslAvailable: null })))).toBe(false)
    expect(noAiCli([...none.slice(1), p('claude', true, false)])).toBe(false)
    expect(noAiCli([])).toBe(false)
  })
})

describe('sidebar', () => {
  it('takes its width and collapsed state from settings', async () => {
    await loadStore(settings({ sidebarWidth: 300, sidebarCollapsed: true }))
    expect(store.getState().sidebarWidth).toBe(300)
    expect(store.getState().sidebarCollapsed).toBe(true)
  })

  it('follows a drag live and saves only on release, clamped', async () => {
    await loadStore()
    const before = vi.mocked(window.api.updateSettings).mock.calls.length
    await store.getState().setSidebarWidth(1000, false)
    expect(store.getState().sidebarWidth).toBe(420)
    expect(vi.mocked(window.api.updateSettings).mock.calls.length).toBe(before)
    await store.getState().setSidebarWidth(100, true)
    expect(store.getState().sidebarWidth).toBe(180)
    expect(window.api.updateSettings).toHaveBeenLastCalledWith({ sidebarWidth: 180 })
  })

  it('toggles collapsed and saves it', async () => {
    await loadStore()
    await store.getState().toggleSidebar()
    expect(store.getState().sidebarCollapsed).toBe(true)
    expect(window.api.updateSettings).toHaveBeenLastCalledWith({ sidebarCollapsed: true })
  })
})

describe('tabs an AI opens through the bridge', () => {
  const openReq = (over: Record<string, unknown> = {}) => ({
    reqId: 'r1',
    provider: 'claude' as const,
    name: 'helper',
    readOnly: true,
    focus: true,
    ...over
  })
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it("go into the user's selected group, with no 「AI 討論區」 group created", async () => {
    await loadStore(
      settings({
        groups: [
          { id: 'g1', name: 'One', accountId: 'work' },
          { id: 'g2', name: 'Two', accountId: 'personal' }
        ]
      })
    )
    store.getState().selectGroup('g2')
    bridgeOpen!(openReq())
    await settle()

    const s = store.getState()
    expect(bridgeResults).toEqual([{ reqId: 'r1', id: s.sessions[0].id }])
    expect(s.sessionGroupId[s.sessions[0].id]).toBe('g2')
    expect(s.settings?.groups.map((g) => g.name)).toEqual(['One', 'Two'])
    // The group's bound account applies, as for the user's own tabs.
    expect(created[0].accountId).toBe('personal')
  })

  it('go into the group the AI named, and start with the model it asked for', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'One', accountId: 'work' }] }))
    bridgeOpen!(openReq({ groupId: null, model: 'opus' }))
    await settle()

    const s = store.getState()
    expect(s.sessionGroupId[s.sessions[0].id]).toBeNull()
    expect(created[0].model).toBe('opus')
  })

  it('go into 未分組 when there are no groups at all', async () => {
    await loadStore()
    bridgeOpen!(openReq())
    await settle()
    const s = store.getState()
    expect(s.sessionGroupId[s.sessions[0].id]).toBeNull()
  })
})

describe('clearGroup and clearAllSessions', () => {
  it('clearGroup closes only sessions in that group and updates activeId', async () => {
    await loadStore(
      settings({
        groups: [
          { id: 'g1', name: 'One', accountId: 'work' },
          { id: 'g2', name: 'Two', accountId: 'personal' }
        ]
      })
    )
    await store.getState().createSession('claude', { groupId: 'g1' })
    await store.getState().createSession('codex', { groupId: 'g2' })
    await store.getState().createSession('claude', { groupId: 'g1' })
    const [a, b, c] = store.getState().sessions.map((x) => x.id)
    expect(store.getState().activeId).toBe(c)

    store.getState().clearGroup('g1')

    expect(killed).toEqual([a, c])
    expect(store.getState().sessions.map((x) => x.id)).toEqual([b])
    expect(store.getState().activeId).toBe(b)
    expect(savedSnapshots[savedSnapshots.length - 1].tabs).toHaveLength(1)
  })

  it('clearAllSessions kills every open tab and clears the snapshot', async () => {
    await loadStore(settings({ groups: [{ id: 'g1', name: 'One', accountId: 'work' }] }))
    await store.getState().createSession('claude', { groupId: 'g1' })
    await store.getState().createSession('codex', { groupId: null })
    const ids = store.getState().sessions.map((x) => x.id)

    store.getState().clearAllSessions()

    expect(killed).toEqual(ids)
    expect(store.getState().sessions).toEqual([])
    expect(store.getState().activeId).toBeNull()
    expect(savedSnapshots[savedSnapshots.length - 1].tabs).toEqual([])
  })
})
