import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduledJob, SessionGroup, SessionInfo } from '../shared/types'
import {
  AgentBridge,
  KEYS,
  LOCAL_CALLER,
  dropInputBox,
  isCommandLine,
  parseRoute,
  pasteSequence,
  cleanPasteText,
  replyAfter,
  stripAnsi,
  tidyLines,
  waitingOnChoice,
  type BridgeCall,
  type Caller,
  type OpenTabRequest
} from './agent-bridge'

type Tab = Record<string, unknown> & { id: string; name: string; owner: string; groupId?: string | null }

/**
 * A bridge over a fake pty. `live` is what pty.list() reports — the user's
 * own tabs start there; tabs opened through the bridge are added as they open.
 */
function makeBridge(live: SessionInfo[] = []) {
  const backlog = new Map<string, string>()
  const writes: [string, string][] = []
  const pty = Object.assign(new EventEmitter(), {
    write: (id: string, data: string) => void writes.push([id, data]),
    list: (): SessionInfo[] => live,
    backlogOf: (id: string) => backlog.get(id) ?? 'banner\r\n',
    sizeOf: () => ({ cols: 80, rows: 24 })
  })
  const opened: OpenTabRequest[] = []
  const renamed: [string, string][] = []
  const moved: [string, string | null][] = []
  const models: [string, string][] = []
  const accountsSet: [string, string | null][] = []
  const currents: [string, string | null][] = []
  const closed: string[] = []
  const restarts: string[] = []
  const readOnlys: [string, boolean][] = []
  const syncs: string[] = []
  let groups: SessionGroup[] = [
    { id: 'g1', name: '科研', accountId: 'work' },
    { id: 'g2', name: 'Play', accountId: 'default' }
  ]
  const accounts = [
    { id: 'work', label: '科研帳號', provider: 'claude' },
    { id: 'me', label: '個人帳號', provider: 'claude' },
    { id: 'cx', label: 'Alt', provider: 'codex' }
  ]
  const bridge = new AgentBridge({
    pty,
    openTab: async (req) => {
      opened.push(req)
      const id = `s${opened.length}`
      live.push({ id, provider: req.provider, cwd: 'C:\\w', status: 'running', ...(req.readOnly ? { readOnly: true } : {}) })
      return id
    },
    closeTab: (id) => {
      closed.push(id)
      const idx = live.findIndex((s) => s.id === id)
      if (idx !== -1) live.splice(idx, 1)
    },
    renameTab: (id, name) => void renamed.push([id, name]),
    moveTab: (id, g) => void moved.push([id, g]),
    setTabModel: (id, model) => {
      models.push([id, model])
      const info = live.find((s) => s.id === id)
      if (info) info.model = model
      return info ?? null
    },
    setTabAccount: (id, acct) => {
      accountsSet.push([id, acct])
      return live.find((s) => s.id === id) ?? null
    },
    restartTab: (id) => {
      restarts.push(id)
      return live.find((s) => s.id === id) ?? null
    },
    setTabReadOnly: (id, ro) => {
      readOnlys.push([id, ro])
      const info = live.find((s) => s.id === id)
      if (info) info.readOnly = ro || undefined
      return info ?? null
    },
    syncSkills: async (device) => {
      syncs.push(device)
      return { synced: true }
    },
    groups: {
      list: () => groups,
      find: (sel) => groups.find((g) => g.id === sel) ?? groups.find((g) => g.name.toLowerCase() === sel.toLowerCase()),
      create: (name, accountId) => {
        const g = { id: `g${groups.length + 1}`, name, accountId }
        groups = [...groups, g]
        return g
      },
      edit: (id, patch) => {
        const g = groups.find((x) => x.id === id)
        if (!g) return null
        Object.assign(g, patch.name ? { name: patch.name } : {}, patch.accountId ? { accountId: patch.accountId } : {})
        return g
      },
      remove: (id) => {
        const had = groups.some((g) => g.id === id)
        groups = groups.filter((g) => g.id !== id)
        return had
      }
    },
    accounts: {
      summary: () => ({ claude: { current: 'default' } }),
      resolve: (provider, sel) => {
        if (sel === 'default') return { id: null, label: '預設帳號' }
        const a = accounts.find((x) => x.provider === provider && (x.id === sel || x.label === sel))
        return a ? { id: a.id, label: a.label } : null
      },
      setCurrent: (provider, id) => void currents.push([provider, id]),
      checkAuth: async () => ({ claude: { current: 'default', accounts: [{ id: 'default', auth: 'ok' }] } })
    },
    infoFile: ''
  })
  const run = (call: Partial<BridgeCall> & { kind: BridgeCall['kind'] }, caller: Caller = LOCAL_CALLER) =>
    bridge.exec({ body: {}, ...call }, caller)
  const list = async (caller: Caller = LOCAL_CALLER) => ((await run({ kind: 'list' }, caller)) as { tabs: Tab[] }).tabs
  return {
    bridge,
    pty,
    live,
    backlog,
    writes,
    opened,
    renamed,
    moved,
    models,
    accountsSet,
    currents,
    closed,
    restarts,
    readOnlys,
    syncs,
    groups: () => groups,
    run,
    list
  }
}

const userTab = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 'u1',
  provider: 'claude',
  cwd: 'D:\\proj',
  status: 'running',
  ...over
})

const remote: Caller = { owner: 'pc-a', allowWrite: false, label: 'PC-A' }
const trusted: Caller = { ...remote, allowWrite: true }

describe('AgentBridge: every tab is visible', () => {
  it("lists the user's own tabs, with where they are and how they run", async () => {
    const b = makeBridge([userTab({ model: 'opus', accountId: 'work' })])
    b.bridge.setTabName('u1', 'my work')
    b.bridge.setTabGroup('u1', 'g1')
    const [t] = await b.list()
    expect(t).toMatchObject({
      id: 'u1',
      name: 'my work',
      owner: 'user',
      readOnly: false,
      cwd: 'D:\\proj',
      model: 'opus',
      accountId: 'work',
      groupId: 'g1',
      status: 'running'
    })
  })

  it('lets this PC and every paired PC read all tabs', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'open', body: { provider: 'codex' } }, remote)
    expect((await b.list(remote)).map((t) => t.id)).toEqual(['u1', 's1'])
    expect((await b.list()).map((t) => t.id)).toEqual(['u1', 's1'])
    const screen = (await b.run({ kind: 'screen', id: 'u1' }, remote)) as { screen: string }
    expect(screen.screen).toContain('banner')
  }, 10_000)

  it('mirrors a tab first seen through its output without printing that output twice', async () => {
    const b = makeBridge([userTab()])
    b.backlog.set('u1', 'hello once\r\n')
    // pty-manager appends to the backlog before emitting, so the chunk is in both.
    b.pty.emit('output', { id: 'u1', data: 'hello once\r\n' })
    const r = (await b.run({ kind: 'screen', id: 'u1' })) as { screen: string }
    expect(r.screen.match(/hello once/g)).toHaveLength(1)
    // Later output is appended live.
    b.pty.emit('output', { id: 'u1', data: 'second\r\n' })
    const r2 = (await b.run({ kind: 'screen', id: 'u1' })) as { screen: string }
    expect(r2.screen).toBe('hello once\nsecond')
  })

  it('answers 404 for a tab that does not exist', async () => {
    const b = makeBridge()
    await expect(b.run({ kind: 'screen', id: 'nope' })).rejects.toMatchObject({ status: 404 })
  })
})

describe('AgentBridge: who may act', () => {
  it('lets this PC type into any tab, slash commands included on a writable one', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'input', id: 'u1', body: { text: '/compact', wait: false } })
    expect(b.writes.map(([id]) => id)).toEqual(['u1', 'u1'])
    expect(b.writes[0][1]).toContain('/compact')
  })

  it('still refuses ! and / in a read-only tab', async () => {
    const b = makeBridge([userTab({ readOnly: true })])
    await expect(b.run({ kind: 'input', id: 'u1', body: { text: '! rm x' } })).rejects.toMatchObject({ status: 400 })
    expect(b.writes).toEqual([])
  })

  it("keeps a paired PC without 可寫入 to reading other tabs", async () => {
    const b = makeBridge([userTab()])
    for (const call of [
      { kind: 'input' as const, id: 'u1', body: { text: 'hi', wait: false } },
      { kind: 'rename' as const, id: 'u1', body: { name: 'x' } },
      { kind: 'move' as const, id: 'u1', body: { group: 'g1' } },
      { kind: 'set-model' as const, id: 'u1', body: { model: 'opus' } },
      { kind: 'set-account' as const, id: 'u1', body: { account: 'default' } },
      { kind: 'close' as const, id: 'u1' }
    ]) {
      await expect(b.run(call, remote)).rejects.toMatchObject({ status: 403 })
    }
    expect(b.writes).toEqual([])
    expect(b.closed).toEqual([])
  })

  it('lets a paired PC type into, rename and close the tabs it opened itself', async () => {
    const b = makeBridge()
    await b.run({ kind: 'open', body: { provider: 'claude', name: 'x' } }, remote)
    expect(b.opened[0]).toMatchObject({ name: 'PC-A／x', readOnly: true })
    await b.run({ kind: 'input', id: 's1', body: { text: 'hi', wait: false } }, remote)
    await b.run({ kind: 'rename', id: 's1', body: { name: 'mine' } }, remote)
    await b.run({ kind: 'close', id: 's1' }, remote)
    expect(b.closed).toEqual(['s1'])
  }, 10_000)

  it('lets a paired PC move, re-model and re-account its own tab, but not anyone else’s', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'open', body: { provider: 'claude' } }, remote)
    await b.run({ kind: 'move', id: 's1', body: { group: 'g1' } }, remote)
    await b.run({ kind: 'set-model', id: 's1', body: { model: 'sonnet' } }, remote)
    await b.run({ kind: 'set-account', id: 's1', body: { account: '個人帳號' } }, remote)
    expect(b.moved).toEqual([['s1', 'g1']])
    expect(b.models).toEqual([['s1', 'sonnet']])
    expect(b.accountsSet).toEqual([['s1', 'me']])
    for (const call of [
      { kind: 'move' as const, id: 'u1', body: { group: 'g1' } },
      { kind: 'set-model' as const, id: 'u1', body: { model: 'sonnet' } },
      { kind: 'set-account' as const, id: 'u1', body: { account: 'default' } }
    ]) {
      await expect(b.run(call, remote)).rejects.toMatchObject({ status: 403 })
    }
    // Its own tab doesn't extend to this PC's groups and default accounts.
    await expect(b.run({ kind: 'create-group', body: { name: 'x' } }, remote)).rejects.toMatchObject({ status: 403 })
    expect(b.moved).toHaveLength(1)
  }, 10_000)

  it('checks ! and / after stripping paste markers, so a marker cannot hide a command', async () => {
    const b = makeBridge([userTab({ readOnly: true })])
    for (const text of [
      '\x1b[200~!rm -rf x',
      '\x1b[201~/permissions',
      '\x1b[200~  ! Set-Content x hi',
      '\x1b[201~\t/model opus',
      '\x1b[200~\x1b[201~\x1b[200~!calc',
      '\x1b[201~\r\n/login',
      // Nested: stripping the inner marker assembles an outer one.
      '\x1b[20\x1b[200~0~!command',
      '\x1b[20\x1b[201~1~/permissions',
      '\x1b[20\x1b[20\x1b[200~0~0~  !calc',
      '\x1b[20\x1b[200~1~\t/model opus'
    ]) {
      await expect(b.run({ kind: 'input', id: 'u1', body: { text, wait: false } })).rejects.toMatchObject({ status: 400 })
    }
    expect(b.writes).toEqual([])
  })

  it('sends the cleaned text to a writable tab, paste markers gone', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'input', id: 'u1', body: { text: 'a\x1b[201~\r\nb', wait: false } })
    expect(b.writes[0]).toEqual(['u1', '\x1b[200~a\nb\x1b[201~'])
  })

  it('refuses text that is nothing but paste markers', async () => {
    const b = makeBridge([userTab()])
    await expect(b.run({ kind: 'input', id: 'u1', body: { text: '\x1b[200~\x1b[201~', wait: false } })).rejects.toMatchObject({
      status: 400
    })
  })

  it('lets a paired PC with 可寫入 control every tab', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'input', id: 'u1', body: { text: 'hi', wait: false } }, trusted)
    await b.run({ kind: 'move', id: 'u1', body: { group: 'Play' } }, trusted)
    expect(b.moved).toEqual([['u1', 'g2']])
  })

  it('gives a paired PC read-only tabs, and writable ones only when allowed', async () => {
    const { bridge, opened } = makeBridge()
    await expect(bridge.exec({ kind: 'open', body: { provider: 'claude', readOnly: false } }, remote)).rejects.toMatchObject({
      status: 403
    })
    expect(opened).toEqual([])
    await bridge.exec({ kind: 'open', body: { provider: 'claude', name: 'x' } }, remote)
    expect(opened[0]).toMatchObject({ name: 'PC-A／x', readOnly: true })
    await bridge.exec({ kind: 'open', body: { provider: 'claude', readOnly: false } }, { ...remote, allowWrite: true })
    expect(opened[1].readOnly).toBe(false)
  }, 10_000)
})

describe('AgentBridge: managing tabs', () => {
  it('renames a tab and tells the renderer', async () => {
    const b = makeBridge([userTab()])
    const r = (await b.run({ kind: 'rename', id: 'u1', body: { name: '  review  ' } })) as Tab
    expect(r.name).toBe('review')
    expect(b.renamed).toEqual([['u1', 'review']])
    expect((await b.list())[0].name).toBe('review')
    await expect(b.run({ kind: 'rename', id: 'u1', body: { name: ' ' } })).rejects.toMatchObject({ status: 400 })
  })

  it('moves a tab to a group named by id or name, or to 未分組', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'move', id: 'u1', body: { group: '科研' } })
    await b.run({ kind: 'move', id: 'u1', body: { group: 'g2' } })
    await b.run({ kind: 'move', id: 'u1', body: { group: null } })
    expect(b.moved).toEqual([
      ['u1', 'g1'],
      ['u1', 'g2'],
      ['u1', null]
    ])
    expect((await b.list())[0].groupId).toBeNull()
    await expect(b.run({ kind: 'move', id: 'u1', body: { group: 'nope' } })).rejects.toMatchObject({ status: 404 })
    await expect(b.run({ kind: 'move', id: 'u1', body: {} })).rejects.toMatchObject({ status: 400 })
  })

  it("switches a tab's model, refusing names that aren't model ids and CLIs without models", async () => {
    const b = makeBridge([userTab(), userTab({ id: 'sh', provider: 'shell' })])
    const r = (await b.run({ kind: 'set-model', id: 'u1', body: { model: 'claude-opus-4-1' } })) as Tab
    expect(b.models).toEqual([['u1', 'claude-opus-4-1']])
    expect(r.model).toBe('claude-opus-4-1')
    await expect(b.run({ kind: 'set-model', id: 'u1', body: { model: 'opus; rm -rf ~' } })).rejects.toMatchObject({
      status: 400
    })
    await expect(b.run({ kind: 'set-model', id: 'u1', body: { model: '--permission-mode' } })).rejects.toMatchObject({
      status: 400
    })
    await expect(b.run({ kind: 'set-model', id: 'sh', body: { model: 'opus' } })).rejects.toMatchObject({ status: 400 })
    expect(b.models).toHaveLength(1)
  })

  it('does not resurrect a closed tab on an immediate list or screen', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'close', id: 'u1' })
    expect(b.closed).toEqual(['u1'])
    expect(await b.list()).toEqual([])
    await expect(b.run({ kind: 'screen', id: 'u1' })).rejects.toMatchObject({ status: 404 })
  })

  it('clears the model override with "", back to the CLI default', async () => {
    const b = makeBridge([userTab({ model: 'opus' })])
    await b.run({ kind: 'set-model', id: 'u1', body: { model: '' } })
    await b.run({ kind: 'set-model', id: 'u1', body: { model: '   ' } })
    expect(b.models).toEqual([
      ['u1', ''],
      ['u1', '']
    ])
    // Absent or not a string is still a mistake, not a reset.
    await expect(b.run({ kind: 'set-model', id: 'u1', body: {} })).rejects.toMatchObject({ status: 400 })
    await expect(b.run({ kind: 'set-model', id: 'u1', body: { model: null } })).rejects.toMatchObject({ status: 400 })
    expect(b.models).toHaveLength(2)
  })

  it("switches a tab's account by label, id or default — only that CLI's accounts", async () => {
    const b = makeBridge([userTab(), userTab({ id: 'cx', provider: 'codex' }), userTab({ id: 'sh', provider: 'shell' })])
    await b.run({ kind: 'set-account', id: 'u1', body: { account: '個人帳號' } })
    await b.run({ kind: 'set-account', id: 'u1', body: { account: 'default' } })
    await b.run({ kind: 'set-account', id: 'cx', body: { account: 'cx' } })
    expect(b.accountsSet).toEqual([
      ['u1', 'me'],
      ['u1', null],
      ['cx', 'cx']
    ])
    await expect(b.run({ kind: 'set-account', id: 'cx', body: { account: '個人帳號' } })).rejects.toMatchObject({
      status: 404
    })
    await expect(b.run({ kind: 'set-account', id: 'sh', body: { account: 'default' } })).rejects.toMatchObject({
      status: 400
    })
  })

  it('opens a tab in a named group, under a named account, with a model', async () => {
    const b = makeBridge()
    await b.run({ kind: 'open', body: { provider: 'claude', group: '科研', account: '科研帳號', model: 'sonnet' } })
    expect(b.opened[0]).toMatchObject({ groupId: 'g1', accountId: 'work', model: 'sonnet' })
    // No group given: the renderer picks (the user's selected group).
    await b.run({ kind: 'open', body: { provider: 'codex' } })
    expect('groupId' in b.opened[1]).toBe(false)
    await expect(b.run({ kind: 'open', body: { provider: 'claude', group: 'nope' } })).rejects.toMatchObject({ status: 404 })
    await expect(b.run({ kind: 'open', body: { provider: 'claude', model: '$(x)' } })).rejects.toMatchObject({ status: 400 })
    expect(b.opened).toHaveLength(2)
  }, 20_000)
})

describe('AgentBridge: groups and accounts', () => {
  it('lists groups with how many tabs each has', async () => {
    const b = makeBridge([userTab(), userTab({ id: 'u2' })])
    b.bridge.setTabGroup('u1', 'g1')
    b.bridge.setTabGroup('u2', null)
    const r = (await b.run({ kind: 'list-groups' }, remote)) as { groups: { id: string; tabs: number }[]; ungroupedTabs: number }
    expect(r.groups.map((g) => [g.id, g.tabs])).toEqual([
      ['g1', 1],
      ['g2', 0]
    ])
    expect(r.ungroupedTabs).toBe(1)
  })

  it('creates, renames and deletes groups, binding accounts by label', async () => {
    const b = makeBridge()
    const c = (await b.run({ kind: 'create-group', body: { name: 'New', account: '個人帳號' } })) as { group: SessionGroup }
    expect(c.group).toMatchObject({ name: 'New', accountId: 'me' })
    await b.run({ kind: 'rename-group', id: 'New', body: { name: 'Newer', account: 'default' } })
    expect(b.groups().find((g) => g.id === c.group.id)).toMatchObject({ name: 'Newer', accountId: 'default' })
    await b.run({ kind: 'delete-group', id: 'Newer' })
    expect(b.groups().map((g) => g.id)).toEqual(['g1', 'g2'])
    await expect(b.run({ kind: 'delete-group', id: 'Newer' })).rejects.toMatchObject({ status: 404 })
    await expect(b.run({ kind: 'rename-group', id: 'g1', body: {} })).rejects.toMatchObject({ status: 400 })
  })

  it('re-files tabs of a deleted group under the first remaining one', async () => {
    const b = makeBridge([userTab()])
    b.bridge.setTabGroup('u1', 'g1')
    await b.run({ kind: 'delete-group', id: 'g1' })
    expect((await b.list())[0].groupId).toBe('g2')
  })

  it("changes a CLI's current account, and lists them", async () => {
    const b = makeBridge()
    await b.run({ kind: 'set-current-account', body: { provider: 'codex', account: 'Alt' } })
    expect(b.currents).toEqual([['codex', 'cx']])
    await expect(b.run({ kind: 'set-current-account', body: { provider: 'shell', account: 'x' } })).rejects.toMatchObject({
      status: 400
    })
    expect(await b.run({ kind: 'list-accounts' }, remote)).toEqual({ accounts: { claude: { current: 'default' } } })
  })

  it('keeps group and default-account changes to this PC and paired PCs with 可寫入', async () => {
    const b = makeBridge()
    for (const call of [
      { kind: 'create-group' as const, body: { name: 'x' } },
      { kind: 'rename-group' as const, id: 'g1', body: { name: 'x' } },
      { kind: 'delete-group' as const, id: 'g1' },
      { kind: 'set-current-account' as const, body: { provider: 'claude', account: 'default' } }
    ]) {
      await expect(b.run(call, remote)).rejects.toMatchObject({ status: 403 })
    }
    expect(b.groups()).toHaveLength(2)
    await b.run({ kind: 'create-group', body: { name: 'x' } }, trusted)
    expect(b.groups()).toHaveLength(3)
  })
})

describe('AgentBridge: log, wait-any, restart, read-only', () => {
  it('reads stripped output incrementally, from the last message by default', async () => {
    const b = makeBridge([userTab()])
    // pty-manager appends to the backlog before emitting (first sight seeds from it).
    b.backlog.set('u1', 'banner\r\n\x1b[31mold\x1b[0m\r\n')
    b.pty.emit('output', { id: 'u1', data: '\x1b[31mold\x1b[0m\r\n' })
    const sent = (await b.run({ kind: 'input', id: 'u1', body: { text: 'hi', wait: false } })) as { sinceOffset: number }
    expect(sent).toMatchObject({ sent: true })
    b.pty.emit('output', { id: 'u1', data: '\x1b[32manswer\x1b[0m\r\n' })
    const r = (await b.run({ kind: 'log', id: 'u1' })) as Record<string, unknown>
    expect(r.since).toBe(sent.sinceOffset)
    expect(r.text).toBe('answer\r\n')
    expect(r.truncated).toBe(false)
    expect(r.hasMore).toBe(false)
    expect(r.nextOffset).toBe(r.latestOffset)
    // From 0: everything kept, escape sequences gone.
    const all = (await b.run({ kind: 'log', id: 'u1', since: 0 })) as Record<string, unknown>
    expect(all.text).toBe('banner\r\nold\r\nanswer\r\n')
    // Paged: maxChars is at least 100, so a long chunk pages.
    b.pty.emit('output', { id: 'u1', data: 'x'.repeat(250) })
    const p1 = (await b.run({ kind: 'log', id: 'u1', since: r.nextOffset as number, maxChars: 100 })) as Record<string, unknown>
    expect(p1.text).toBe('x'.repeat(100))
    expect(p1.hasMore).toBe(true)
    const p2 = (await b.run({ kind: 'log', id: 'u1', since: p1.nextOffset as number, maxChars: 100_000 })) as Record<string, unknown>
    expect(p2.text).toBe('x'.repeat(150))
  })

  it('returns the first tab to settle, counting one that answered before the call', async () => {
    const b = makeBridge([userTab(), userTab({ id: 'u2' })])
    await b.run({ kind: 'input', id: 'u1', body: { text: 'slow', wait: false } })
    await b.run({ kind: 'input', id: 'u2', body: { text: 'fast', wait: false } })
    b.pty.emit('output', { id: 'u2', data: 'done\r\n' })
    const r = (await b.run({ kind: 'wait-any', body: { tabs: ['u1', 'u2'], quietMs: 300, startMs: 60_000 } })) as {
      settled: boolean
      winner: { id: string; screen: string } | null
      tabs: unknown[]
    }
    expect(r.settled).toBe(true)
    expect(r.winner?.id).toBe('u2')
    expect(r.winner?.screen).toContain('done')
    expect(r.tabs).toHaveLength(2)
  }, 10_000)

  it('times out when no tab settles, and checks the tab list', async () => {
    const b = makeBridge([userTab()])
    await b.run({ kind: 'input', id: 'u1', body: { text: 'slow', wait: false } })
    const r = (await b.run({ kind: 'wait-any', body: { tabs: ['u1'], quietMs: 300, startMs: 60_000, timeoutMs: 1000 } })) as {
      settled: boolean
      winner: unknown
    }
    expect(r).toMatchObject({ settled: false, winner: null })
    await expect(b.run({ kind: 'wait-any', body: { tabs: [] } })).rejects.toMatchObject({ status: 400 })
    await expect(b.run({ kind: 'wait-any', body: { tabs: ['nope'] } })).rejects.toMatchObject({ status: 404 })
  }, 10_000)

  it('restarts a tab; a paired PC only its own without 可寫入', async () => {
    const b = makeBridge([userTab()])
    await expect(b.run({ kind: 'restart', id: 'u1', body: { wait: false } }, remote)).rejects.toMatchObject({ status: 403 })
    const r = (await b.run({ kind: 'restart', id: 'u1', body: { wait: false } })) as Record<string, unknown>
    expect(r).toMatchObject({ id: 'u1', ready: true })
    expect(b.restarts).toEqual(['u1'])
  })

  it('switches read-only mode; lifting it needs write permission, and never on a shell', async () => {
    const b = makeBridge([userTab(), userTab({ id: 'sh', provider: 'shell' })])
    const on = (await b.run({ kind: 'set-readonly', id: 'u1', body: { readOnly: true, wait: false } })) as Record<string, unknown>
    expect(on.readOnly).toBe(true)
    expect(b.readOnlys).toEqual([['u1', true]])
    // Already so: no restart.
    await b.run({ kind: 'set-readonly', id: 'u1', body: { readOnly: true, wait: false } })
    expect(b.readOnlys).toHaveLength(1)
    await expect(b.run({ kind: 'set-readonly', id: 'u1', body: { readOnly: false } }, trusted)).resolves.toMatchObject({
      readOnly: false
    })
    await expect(b.run({ kind: 'set-readonly', id: 'u1', body: { readOnly: 'no' } })).rejects.toMatchObject({ status: 400 })
    await expect(b.run({ kind: 'set-readonly', id: 'sh', body: { readOnly: true } })).rejects.toMatchObject({ status: 400 })
    // A paired PC without 可寫入, on a tab of its own, may lock it but not unlock it.
    const own = (await b.run({ kind: 'open', body: { provider: 'claude' } }, remote)) as { id: string }
    await expect(b.run({ kind: 'set-readonly', id: own.id, body: { readOnly: false } }, remote)).rejects.toMatchObject({
      status: 403
    })
  }, 10_000)

  it('opens a shell tab only writable, and only for a caller allowed to', async () => {
    const b = makeBridge()
    await expect(b.run({ kind: 'open', body: { provider: 'shell' } })).rejects.toMatchObject({ status: 400 })
    await expect(b.run({ kind: 'open', body: { provider: 'shell', readOnly: false } }, remote)).rejects.toMatchObject({
      status: 403
    })
    expect(b.opened).toEqual([])
    await b.run({ kind: 'open', body: { provider: 'shell', readOnly: false, model: 'opus', account: 'work' } })
    expect(b.opened[0]).toMatchObject({ provider: 'shell', readOnly: false })
    expect(b.opened[0].model).toBeUndefined()
    expect(b.opened[0].accountId).toBeUndefined()
  }, 10_000)

  it('presses ctrl+c', async () => {
    const b = makeBridge([userTab()])
    expect(KEYS['ctrl+c']).toBe('\x03')
    expect(KEYS['ctrl+d']).toBe('\x04')
    await b.run({ kind: 'input', id: 'u1', body: { key: 'ctrl+c', quietMs: 300, startMs: 500 } })
    expect(b.writes).toEqual([['u1', '\x03']])
  }, 10_000)

  it('lists accounts with their sign-in state when asked', async () => {
    const b = makeBridge()
    expect(await b.run({ kind: 'list-accounts' })).toEqual({ accounts: { claude: { current: 'default' } } })
    expect(await b.run({ kind: 'list-accounts', checkAuth: true })).toMatchObject({
      accounts: { claude: { accounts: [{ id: 'default', auth: 'ok' }] } }
    })
  })

  it('starts a skills sync only for this PC', async () => {
    const b = makeBridge()
    await expect(b.run({ kind: 'sync-skills', id: 'pc-b' })).resolves.toMatchObject({ ok: true, device: 'pc-b', synced: true })
    expect(b.syncs).toEqual(['pc-b'])
    await expect(b.run({ kind: 'sync-skills', id: 'pc-b' }, trusted)).rejects.toMatchObject({ status: 403 })
  })
})

describe('stripAnsi', () => {
  it('removes CSI and OSC sequences', () => {
    expect(stripAnsi('\x1b[1;31mred\x1b[0m \x1b]0;title\x07ok')).toBe('red ok')
  })
})

describe('KEYS', () => {
  it('can pick any numbered option 1–9', () => {
    for (let n = 1; n <= 9; n++) expect(KEYS[String(n)]).toBe(String(n))
  })
})

describe('cleanPasteText', () => {
  it('is what isCommandLine must see: markers stripped, CRLF normalized', () => {
    expect(cleanPasteText('\x1b[200~!cmd')).toBe('!cmd')
    expect(isCommandLine('\x1b[200~!cmd')).toBe(false) // the raw text hides it…
    expect(isCommandLine(cleanPasteText('\x1b[200~!cmd'))).toBe(true) // …the cleaned text doesn't
    expect(cleanPasteText('a\r\n\x1b[201~b')).toBe('a\nb')
    expect(pasteSequence('\x1b[200~x').paste).toBe(`\x1b[200~${cleanPasteText('\x1b[200~x')}\x1b[201~`)
  })

  it('strips nested markers to a fixed point, so cleaning twice changes nothing', () => {
    for (const [raw, want] of [
      ['\x1b[20\x1b[200~0~!command', '!command'],
      ['\x1b[20\x1b[201~1~/permissions', '/permissions'],
      // Three deep: each pass assembles the next marker out.
      ['\x1b[20\x1b[20\x1b[200~0~0~x', 'x'],
      // A marker between \r and \n leaves a CRLF that must be normalized too.
      ['a\r\x1b[200~\nb', 'a\nb']
    ]) {
      const once = cleanPasteText(raw)
      expect(once).toBe(want)
      expect(cleanPasteText(once)).toBe(once)
      expect(once).not.toContain('\x1b[20')
    }
    expect(isCommandLine(cleanPasteText('\x1b[20\x1b[200~0~!command'))).toBe(true)
    // What gets pasted is exactly what was validated, wrapped once.
    const clean = cleanPasteText('\x1b[20\x1b[201~1~/permissions')
    expect(pasteSequence(clean).paste).toBe(`\x1b[200~${clean}\x1b[201~`)
  })

  it('ends a paste only at its own closing marker, even with nested ones inside', () => {
    const { paste } = pasteSequence('a\x1b[20\x1b[201~1~b')
    expect(paste).toBe('\x1b[200~ab\x1b[201~')
    expect(paste.split('\x1b[201~')).toHaveLength(2)
  })
})

describe('pasteSequence', () => {
  it('wraps text in bracketed-paste markers and submits separately', () => {
    expect(pasteSequence('hi')).toEqual({ paste: '\x1b[200~hi\x1b[201~', submit: '\r' })
  })

  it('normalizes CRLF and strips paste markers smuggled into the text', () => {
    const { paste } = pasteSequence('a\r\nb\x1b[201~c')
    expect(paste).toBe('\x1b[200~a\nbc\x1b[201~')
  })
})

describe('isCommandLine', () => {
  it('flags shell and slash commands, even indented', () => {
    expect(isCommandLine('! Set-Content hacked.txt hi')).toBe(true)
    expect(isCommandLine('  /permissions')).toBe(true)
    expect(isCommandLine('\n!rm x')).toBe(true)
  })

  it('lets ordinary messages through, including ones that mention ! or /', () => {
    expect(isCommandLine('解釋 TCP！')).toBe(false)
    expect(isCommandLine('路徑是 C:/x，用 /init 會怎樣？')).toBe(false)
  })
})

describe('tidyLines', () => {
  it('right-trims lines and drops trailing blanks', () => {
    expect(tidyLines(['a  ', ' b', '', '   '])).toEqual(['a', ' b'])
  })
})

describe('replyAfter', () => {
  it('returns what follows the echo of the message', () => {
    expect(replyAfter(['> 解釋 TCP', 'TCP 是…', '它會重送', '', ''], '解釋 TCP')).toBe('TCP 是…\n它會重送')
  })

  it('ends a multi-line echo at the message\'s last line, even when wrapped and indented', () => {
    const lines = ['> 第一行', '  第二行', '  第三行', '回答：好']
    expect(replyAfter(lines, '第一行\n第二行\n第三行\n')).toBe('回答：好')
  })

  it('is not fooled by an answer that quotes the message', () => {
    const lines = ['> 再一題', '回答：你說了「再一題」', '>']
    expect(replyAfter(lines, '再一題')).toBe('回答：你說了「再一題」')
  })

  it('skips earlier screen text above the echo (Codex inserts above its input box)', () => {
    const lines = ['  >_ OpenAI Codex', '› 上一題', '舊回答', '› 這一題', '', '• 新回答', '', '› Ask Codex to do anything', '', '  gpt · dir']
    expect(replyAfter(lines, '這一題')).toBe('• 新回答')
  })
})

describe('dropInputBox', () => {
  it('cuts the framed prompt and status line under the answer', () => {
    const lines = ['答案', '───', '>', '───', '? for shortcuts   plan · Gemini']
    expect(dropInputBox(lines)).toEqual(['答案'])
  })

  it('keeps a quote inside the answer that more text follows', () => {
    const lines = ['> 引用', '說明', '───', '❯ ', '───']
    expect(dropInputBox(lines)).toEqual(['> 引用', '說明'])
  })

  it('leaves lines alone when there is no prompt', () => {
    expect(dropInputBox(['a', 'b'])).toEqual(['a', 'b'])
  })

  it('collapses the unfilled screen rows between the answer and the status line', () => {
    const lines = ['> 問', '● 答', '', '', '', '', '   Update available!', '───', '❯', '───']
    expect(replyAfter(lines, '問')).toBe('● 答\n\n   Update available!')
  })

  it('returns everything when the echo is not found', () => {
    expect(replyAfter(['x', 'y'], 'not there')).toBe('x\ny')
  })
})

describe('parseRoute', () => {
  it('maps every endpoint', () => {
    expect(parseRoute('GET', '/v1/tabs')).toEqual({ kind: 'list' })
    expect(parseRoute('POST', '/v1/tabs')).toEqual({ kind: 'open' })
    expect(parseRoute('POST', '/v1/tabs/s1/input')).toEqual({ kind: 'input', id: 's1' })
    expect(parseRoute('GET', '/v1/tabs/s1/screen')).toEqual({ kind: 'screen', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/wait')).toEqual({ kind: 'wait', id: 's1' })
    expect(parseRoute('DELETE', '/v1/tabs/s1')).toEqual({ kind: 'close', id: 's1' })
    expect(parseRoute('GET', '/v1/tabs/s1/log')).toEqual({ kind: 'log', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/restart')).toEqual({ kind: 'restart', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/readonly')).toEqual({ kind: 'set-readonly', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/wait-any')).toEqual({ kind: 'wait-any' })
    expect(parseRoute('POST', '/v1/devices/abc-1/tabs/wait-any')).toEqual({ kind: 'wait-any', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/files/push')).toEqual({ kind: 'push-file', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/files/pull')).toEqual({ kind: 'pull-file', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/sync/skills')).toEqual({ kind: 'sync-skills', device: 'abc-1' })
    expect(parseRoute('GET', '/v1/tabs/wait-any')).toBeNull()
    expect(parseRoute('POST', '/v1/tabs/s1/log')).toBeNull()
    expect(parseRoute('GET', '/v1/devices/abc-1/files/push')).toBeNull()
    expect(parseRoute('POST', '/v1/files/push')).toBeNull()
  })

  it('maps the same endpoints on a paired device, and the LAN ones', () => {
    expect(parseRoute('GET', '/v1/devices')).toEqual({ kind: 'devices' })
    expect(parseRoute('GET', '/v1/devices/abc-1/tabs')).toEqual({ kind: 'list', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/tabs/s1/input')).toEqual({ kind: 'input', id: 's1', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/lan/pairing')).toEqual({ kind: 'pairing-start' })
    expect(parseRoute('DELETE', '/v1/lan/pairing')).toEqual({ kind: 'pairing-stop' })
    expect(parseRoute('POST', '/v1/lan/pair')).toEqual({ kind: 'pair' })
    expect(parseRoute('GET', '/v1/devices/../tabs')).toBeNull()
  })

  it('maps the tab management, group and account endpoints, locally and on a device', () => {
    expect(parseRoute('POST', '/v1/tabs/s1/rename')).toEqual({ kind: 'rename', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/move')).toEqual({ kind: 'move', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/model')).toEqual({ kind: 'set-model', id: 's1' })
    expect(parseRoute('POST', '/v1/tabs/s1/account')).toEqual({ kind: 'set-account', id: 's1' })
    expect(parseRoute('GET', '/v1/groups')).toEqual({ kind: 'list-groups' })
    expect(parseRoute('POST', '/v1/groups')).toEqual({ kind: 'create-group' })
    expect(parseRoute('POST', '/v1/groups/g1/rename')).toEqual({ kind: 'rename-group', id: 'g1' })
    expect(parseRoute('DELETE', `/v1/groups/${encodeURIComponent('科研 專案')}`)).toEqual({ kind: 'delete-group', id: '科研 專案' })
    expect(parseRoute('GET', '/v1/accounts')).toEqual({ kind: 'list-accounts' })
    expect(parseRoute('POST', '/v1/accounts/current')).toEqual({ kind: 'set-current-account' })
    expect(parseRoute('POST', '/v1/devices/abc-1/tabs/s1/model')).toEqual({ kind: 'set-model', id: 's1', device: 'abc-1' })
    expect(parseRoute('GET', '/v1/devices/abc-1/groups')).toEqual({ kind: 'list-groups', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/accounts/current')).toEqual({ kind: 'set-current-account', device: 'abc-1' })
  })

  it('rejects wrong methods, unknown actions and unusable group names', () => {
    expect(parseRoute('GET', '/v1/tabs/s1/rename')).toBeNull()
    expect(parseRoute('POST', '/v1/tabs/s1/constructor')).toBeNull()
    expect(parseRoute('POST', '/v1/tabs/s1/explode')).toBeNull()
    expect(parseRoute('DELETE', '/v1/groups')).toBeNull()
    expect(parseRoute('GET', '/v1/groups/g1')).toBeNull()
    expect(parseRoute('DELETE', '/v1/groups/..')).toBeNull()
    expect(parseRoute('DELETE', '/v1/groups/%2e%2e')).toBeNull()
    expect(parseRoute('DELETE', '/v1/groups/%E0%A4%A')).toBeNull()
    expect(parseRoute('POST', '/v1/accounts')).toBeNull()
    expect(parseRoute('GET', '/v1/accounts/current')).toBeNull()
  })

  it('rejects wrong methods and unknown paths', () => {
    expect(parseRoute('DELETE', '/v1/tabs')).toBeNull()
    expect(parseRoute('GET', '/v1/tabs/s1/input')).toBeNull()
    expect(parseRoute('POST', '/v1/tabs/s1/screen')).toBeNull()
    expect(parseRoute('GET', '/v1/other')).toBeNull()
    expect(parseRoute('GET', '/v1/tabs/../x')).toBeNull()
  })

  it('maps local shell and schedule endpoints', () => {
    expect(parseRoute('POST', '/v1/shell')).toEqual({ kind: 'local-shell' })
    expect(parseRoute('GET', '/v1/shell')).toBeNull()
    expect(parseRoute('GET', '/v1/schedules')).toEqual({ kind: 'list-schedules' })
    expect(parseRoute('POST', '/v1/schedules')).toEqual({ kind: 'create-schedule' })
    expect(parseRoute('DELETE', '/v1/schedules/j1')).toEqual({ kind: 'delete-schedule', id: 'j1' })
    expect(parseRoute('POST', '/v1/schedules/j1/toggle')).toEqual({ kind: 'toggle-schedule', id: 'j1' })
    expect(parseRoute('POST', '/v1/schedules/j1/run')).toEqual({ kind: 'run-schedule', id: 'j1' })
    expect(parseRoute('GET', '/v1/devices/abc-1/schedules')).toEqual({ kind: 'list-schedules', device: 'abc-1' })
    expect(parseRoute('POST', '/v1/devices/abc-1/schedules/j1/run')).toEqual({ kind: 'run-schedule', id: 'j1', device: 'abc-1' })
  })
})

describe('AgentBridge local-shell and schedules', () => {
  it('handles POST /v1/shell for local callers and validates command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'baguette-bridge-sh-'))
    const infoFile = join(dir, 'agent-bridge.json')
    const pty = Object.assign(new EventEmitter(), {
      write: () => {},
      list: (): SessionInfo[] => [],
      backlogOf: () => '',
      sizeOf: () => ({ cols: 80, rows: 24 })
    })
    const calls: unknown[] = []
    const bridge = new AgentBridge({
      pty,
      openTab: async () => 's1',
      closeTab: () => {},
      infoFile,
      localShell: async (req) => {
        calls.push(req)
        return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false, truncated: false, durationMs: 5 }
      }
    })
    try {
      await bridge.start()
      const info = JSON.parse(readFileSync(infoFile, 'utf8')) as { port: number; token: string }
      const bad = await fetch(`http://127.0.0.1:${info.port}/v1/shell`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ command: '   ' })
      })
      expect(bad.status).toBe(400)

      const good = await fetch(`http://127.0.0.1:${info.port}/v1/shell`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'Write-Output hi', timeoutMs: 5000 })
      })
      expect(good.status).toBe(200)
      const json = (await good.json()) as { exitCode: number; stdout: string }
      expect(json.exitCode).toBe(0)
      expect(json.stdout).toBe('ok\n')
      expect(calls).toHaveLength(1)
    } finally {
      bridge.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('executes schedule bridge calls and gates writes for read-only remote callers', async () => {
    const jobs: ScheduledJob[] = []
    const pty = Object.assign(new EventEmitter(), {
      write: () => {},
      list: (): SessionInfo[] => [],
      backlogOf: () => '',
      sizeOf: () => ({ cols: 80, rows: 24 })
    })
    const bridge = new AgentBridge({
      pty,
      openTab: async () => 's1',
      closeTab: () => {},
      infoFile: '',
      schedules: {
        list: () => jobs,
        create: (input) => {
          const i = input as { name: string; provider: ScheduledJob['provider']; prompt: string }
          const j: ScheduledJob = {
            id: 'j1',
            name: i.name,
            enabled: true,
            kind: 'interval',
            everyMinutes: 10,
            provider: i.provider,
            prompt: i.prompt,
            createdAt: 1,
            nextRunAt: 2,
            runCount: 0
          }
          jobs.push(j)
          return j
        },
        delete: (id) => {
          const idx = jobs.findIndex((x) => x.id === id)
          if (idx === -1) return false
          jobs.splice(idx, 1)
          return true
        },
        toggle: (id, enabled) => {
          const j = jobs.find((x) => x.id === id)
          if (!j) return null
          j.enabled = enabled
          return j
        },
        runNow: async (id) => jobs.find((x) => x.id === id) ?? null
      }
    })

    const remoteRo: Caller = { owner: 'peer-1', allowWrite: false }
    await expect(bridge.exec({ kind: 'list-schedules', body: {} }, remoteRo)).resolves.toEqual({ schedules: [] })
    await expect(
      bridge.exec({ kind: 'create-schedule', body: { name: 'x', provider: 'claude', prompt: 'hi' } }, remoteRo)
    ).rejects.toThrow(/可寫入/)

    await expect(
      bridge.exec({ kind: 'create-schedule', body: { name: 'x', provider: 'claude', prompt: 'hi' } }, LOCAL_CALLER)
    ).resolves.toMatchObject({ schedule: { id: 'j1' } })
    await expect(
      bridge.exec({ kind: 'toggle-schedule', id: 'j1', body: { enabled: false } }, LOCAL_CALLER)
    ).resolves.toMatchObject({ schedule: { id: 'j1', enabled: false } })
    await expect(bridge.exec({ kind: 'run-schedule', id: 'j1', body: {} }, LOCAL_CALLER)).resolves.toMatchObject({
      schedule: { id: 'j1' }
    })
    await expect(bridge.exec({ kind: 'delete-schedule', id: 'j1', body: {} }, LOCAL_CALLER)).resolves.toEqual({
      deleted: 'j1'
    })
  })
})

describe('waitingOnChoice', () => {
  // The real screen from the QA run (Claude Code 2.x, untrusted folder).
  const TRUST = [
    ' Accessing workspace:',
    '',
    ' D:\\dev',
    '',
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your",
    " team). If not, take a moment to review what's in this folder first.",
    '',
    " Claude Code'll be able to read, edit, and execute files here.",
    '',
    ' ❯ 1. Yes, I trust this folder',
    '   2. No, exit',
    '',
    ' Enter to confirm · Esc to cancel'
  ]
  const PERMISSION = [
    ' Bash command',
    '',
    '   rm -rf build',
    '   Remove build output',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    "   2. Yes, and don't ask again for rm commands in D:\\dev",
    '   3. No, and tell Claude what to do differently (esc)'
  ]
  const IDLE_CLAUDE = [
    '● Done — the tests pass.',
    '',
    '╭──────────────────────────────────────────────╮',
    '│ >                                            │',
    '╰──────────────────────────────────────────────╯',
    '  ? for shortcuts'
  ]
  const IDLE_CODEX = ['• Updated README.md', '', '› Ask Codex to do anything', '', '  ⏎ send   ⇧⏎ newline   ⌃C quit']

  it('sees the folder-trust dialog and a tool permission prompt', () => {
    expect(waitingOnChoice(TRUST)).toBe(true)
    expect(waitingOnChoice(PERMISSION)).toBe(true)
    expect(waitingOnChoice(['Overwrite existing file? (y/N)'])).toBe(true)
  })

  it('does not mistake an idle input box for a dialog', () => {
    expect(waitingOnChoice(IDLE_CLAUDE)).toBe(false)
    expect(waitingOnChoice(IDLE_CODEX)).toBe(false)
    expect(waitingOnChoice([])).toBe(false)
  })

  it('only looks at the bottom of the screen (an old answered dialog scrolled up is fine)', () => {
    expect(waitingOnChoice([...PERMISSION, ...Array(20).fill('output line'), ...IDLE_CLAUDE])).toBe(false)
  })
})
