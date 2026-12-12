import { beforeEach, describe, expect, it, vi } from 'vitest'
// vi.mock calls below are hoisted above this import by vitest.
import { PtyManager } from './pty-manager'

// Which conversation a restarted tab opens is decided by PtyManager from
// what it remembers about the tab. These pin the account-switch rules: a new
// account means a new conversation, and nothing remembered from the old
// account (an id, "someone typed here") may steer the next restart.
//
// No process is spawned: the providers mock records the args each launch
// would use and reports the CLI as missing, which PtyManager handles as a
// failed launch (status 'error'), leaving the tab in place.

vi.mock('electron', () => ({ shell: { openExternal: async () => {} } }))

const launches: { provider: string; args: string[]; configDir?: string }[] = []
let mockedResolved: { command: string; args: string[] } | null = null

vi.mock('./providers', () => ({
  resolveClaudeLaunch: (_cwd: string, configDir: string | undefined, args: string[]) => {
    launches.push({ provider: 'claude', args, configDir })
    return mockedResolved ? { ...mockedResolved, args } : null
  },
  resolveLaunch: (provider: string, _cwd: string, args: string[]) => {
    launches.push({ provider, args })
    return mockedResolved ? { ...mockedResolved, args } : null
  },
  claudeCredentialsPath: async () => null,
  claudeProjectDirectory: async () => null,
  livePath: (env: NodeJS.ProcessEnv) => env.PATH ?? env.Path ?? '',
  pathKey: (env: NodeJS.ProcessEnv) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
}))

beforeEach(() => {
  launches.length = 0
  mockedResolved = null
})

const lastArgs = (): string[] => launches[launches.length - 1].args

function claudeTab(pm: InstanceType<typeof PtyManager>, over: Record<string, unknown> = {}) {
  return pm.create({
    provider: 'claude',
    cwd: 'C:\\work',
    accountId: 'work',
    claudeConfigDir: 'C:\\acc\\work',
    launch: { kind: 'new' },
    ...over
  })
}

describe('PtyManager.restart', () => {
  it('continues a tab someone typed into, and starts fresh in one nobody did', () => {
    const pm = new PtyManager()
    const info = claudeTab(pm)
    pm.restart(info.id)
    expect(lastArgs()).toEqual([])
    pm.write(info.id, 'hi')
    pm.restart(info.id)
    expect(lastArgs()).toEqual(['--continue'])
  })
})

describe('PtyManager.setReadOnly', () => {
  it('relaunches with the read-only flags and back, resuming the conversation', () => {
    const pm = new PtyManager()
    const info = claudeTab(pm)
    pm.write(info.id, 'hi')
    const before = launches.length
    const ro = pm.setReadOnly(info.id, true)
    expect(ro?.readOnly).toBe(true)
    expect(launches.length).toBe(before + 1)
    expect(lastArgs()).toContain('--continue')
    expect(lastArgs()).toContain('--permission-mode')
    const rw = pm.setReadOnly(info.id, false)
    expect(rw?.readOnly).toBeUndefined()
    expect(lastArgs()).not.toContain('--permission-mode')
  })

  it('is a no-op when the mode is already the one asked for', () => {
    const pm = new PtyManager()
    const info = claudeTab(pm, { readOnly: true })
    const before = launches.length
    expect(pm.setReadOnly(info.id, true)?.readOnly).toBe(true)
    expect(launches.length).toBe(before)
  })

  it('refuses a shell tab and returns null for a tab that is gone', () => {
    const pm = new PtyManager()
    const sh = pm.create({ provider: 'shell', cwd: 'C:\\work', launch: { kind: 'new' } })
    expect(() => pm.setReadOnly(sh.id, true)).toThrow()
    expect(pm.setReadOnly('nope', true)).toBeNull()
  })
})

describe('PtyManager.switchAccount', () => {
  it("forgets the old account's typing, so a restart right after starts fresh rather than --continue", () => {
    const pm = new PtyManager()
    const info = claudeTab(pm)
    pm.write(info.id, 'hello from the old account')

    pm.switchAccount(info.id, { accountId: 'me', claudeConfigDir: 'C:\\acc\\me' })
    expect(launches[launches.length - 1]).toEqual({ provider: 'claude', args: [], configDir: 'C:\\acc\\me' })

    pm.restart(info.id)
    expect(lastArgs()).toEqual([])
    pm.setModel(info.id, 'opus')
    expect(lastArgs()).toEqual(['--model', 'opus'])
  })

  it('drops the conversation id and records the new account', () => {
    const pm = new PtyManager()
    const info = claudeTab(pm, { launch: { kind: 'resume', sessionId: 'conv-1' } })
    expect(info.claudeSessionId).toBe('conv-1')
    const after = pm.switchAccount(info.id, { accountId: 'me', claudeConfigDir: 'C:\\acc\\me' })
    expect(after?.claudeSessionId).toBeUndefined()
    expect(after?.accountId).toBe('me')
    pm.restart(info.id)
    expect(lastArgs()).toEqual([])
  })

  it('is a no-op for the account the tab already has: no restart, conversation kept', () => {
    const pm = new PtyManager()
    const info = claudeTab(pm, { launch: { kind: 'resume', sessionId: 'conv-1' } })
    const before = launches.length
    const after = pm.switchAccount(info.id, { accountId: 'work', claudeConfigDir: 'C:\\acc\\work' })
    expect(launches.length).toBe(before)
    expect(after?.claudeSessionId).toBe('conv-1')
    expect(after?.accountId).toBe('work')
  })

  it("treats 'default' and no account as the same one", () => {
    const pm = new PtyManager()
    const info = pm.create({ provider: 'codex', cwd: 'C:\\w', launch: { kind: 'new' } })
    const before = launches.length
    pm.switchAccount(info.id, { accountId: 'default' })
    pm.switchAccount(info.id, {})
    expect(launches.length).toBe(before)
    pm.switchAccount(info.id, { accountId: 'alt', accountDir: 'C:\\acc\\codex\\alt' })
    expect(launches.length).toBe(before + 1)
  })

  it('returns null for a tab that is gone', () => {
    expect(new PtyManager().switchAccount('nope', {})).toBeNull()
  })
})

describe('PtyManager fast resume fallback', () => {
  function fakePtyMod() {
    const spawns: { exitCb?: (e: { exitCode: number }) => void; dataCb?: (d: string) => void }[] = []
    const mod = {
      spawn: () => {
        const rec: { exitCb?: (e: { exitCode: number }) => void; dataCb?: (d: string) => void } = {}
        spawns.push(rec)
        return {
          pid: spawns.length,
          onData: (cb: (d: string) => void) => {
            rec.dataCb = cb
          },
          onExit: (cb: (e: { exitCode: number }) => void) => {
            rec.exitCb = cb
          },
          write: () => {},
          resize: () => {},
          kill: () => {}
        }
      }
    }
    return { mod, spawns }
  }

  it('falls back once to a fresh session when --continue fails immediately on setModel', () => {
    mockedResolved = { command: 'claude.exe', args: [] }
    const { mod, spawns } = fakePtyMod()
    const pm = new PtyManager(mod)
    const info = pm.create({ provider: 'claude', cwd: 'C:\\work', launch: { kind: 'new' } })
    pm.write(info.id, 'hi')

    // Model switch passes --model + --continue.
    pm.setModel(info.id, 'sonnet')
    expect(lastArgs()).toEqual(['--model', 'sonnet', '--continue'])
    expect(spawns).toHaveLength(2)

    // Simulate CLI exiting 1 immediately ("No conversation found to continue").
    spawns[1].exitCb?.({ exitCode: 1 })
    expect(spawns).toHaveLength(3)
    expect(lastArgs()).toEqual(['--model', 'sonnet'])
    expect(pm.list()[0].status).toBe('running')

    // If that fresh launch also exits 1, do not loop indefinitely.
    spawns[2].exitCb?.({ exitCode: 1 })
    expect(spawns).toHaveLength(3)
    expect(pm.list()[0].status).toBe('exited')
  })
})
