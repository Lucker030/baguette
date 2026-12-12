import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSelfSigned } from './link-cert'
import { LinkMcp, type LinkTabInfo } from './link-mcp'
import { CompetitionGuard } from './link-policy'
import { LinkServer } from './link-server'
import { LinkStore } from './link-store'
import { LinkTaskQueue } from './link-tasks'

// The real baguette-link binary (Go, /link) against real link servers:
// proves the two implementations of docs/link-protocol.md agree — CPace
// bytes, TLS pinning both ways, tokens, MCP framing — and that one node can
// be paired with several baguettes (the main PC and the idle PC), each its
// own MCP server. Runs when BAGUETTE_LINK_BIN points at a built binary (CI
// builds one first); skipped otherwise so a machine without Go still runs
// the rest.

const BIN = process.env.BAGUETTE_LINK_BIN ?? ''
const run = BIN && existsSync(BIN) ? describe : describe.skip

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const plain = { seal: (s: string) => ({ enc: 'plain' as const, data: s }), open: (v: unknown) => (v as { data?: string })?.data ?? null }

interface Host {
  server: LinkServer
  store: LinkStore
  port: number
}

let dir: string
let home: string
let main: Host
let idle: Host

async function makeHost(name: string, tabs: LinkTabInfo[]): Promise<Host> {
  const store = new LinkStore(join(dir, `${name}.json`), plain, quiet)
  const identity = store.serverIdentity(() => generateSelfSigned(`baguette-${name}`))
  const queue = new LinkTaskQueue(
    { quietFor: () => Infinity, check: () => 'ok', run: async (_t, p) => ({ result: `${name} answers: ${p}`, settled: true }) },
    { sleep: async () => {} }
  )
  const mcp = new LinkMcp({
    source: { tabs: () => tabs, tail: async (_id, n) => Array.from({ length: n }, (_, i) => `l${i}`) },
    guard: new CompetitionGuard(() => undefined),
    queue,
    version: 'e2e',
    hostname: name,
    audit: () => {}
  })
  const server = new LinkServer({ store, identity, mcp, queue, version: 'e2e', hostname: name, audit: () => {}, log: quiet })
  const port = await server.start({ address: '127.0.0.1' }, 0)
  // Approve as soon as the code checks out, as the user would.
  server.on('changed', () => {
    for (const r of server.pairing.list()) if (r.state === 'awaiting_approval') server.pairing.approve(r.id)
  })
  return { server, store, port }
}

const tab = (id: string, name: string, accountId: string): LinkTabInfo => ({
  id,
  name,
  provider: 'claude',
  accountId,
  accountLabel: accountId,
  exited: false,
  active: false
})

function spawnLink(args: string[]): ChildProcessWithoutNullStreams {
  return spawn(BIN, args, { env: { ...process.env, BAGUETTE_LINK_HOME: home, PATH: '' }, stdio: 'pipe' })
}

/** Run to exit, typing the code shown on `host`'s screen (optionally a wrong one first). */
function runLink(args: string[], host?: Host, wrongFirst = false): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawnLink(args)
    let out = ''
    let answered = 0
    const onData = (d: Buffer): void => {
      out += d.toString('utf8')
      const prompts = out.split('Enter the code:').length - 1
      if (host && prompts > answered) {
        answered = prompts
        const code = host.server.pairing.list().find((x) => x.state === 'code')!.code
        p.stdin.write(`${wrongFirst && answered === 1 ? (code === '000000' ? '000001' : '000000') : code}\n`)
      }
    }
    p.stdout.on('data', onData)
    p.stderr.on('data', onData)
    p.on('error', reject)
    p.on('close', (code) => resolve({ code: code ?? -1, out }))
    setTimeout(() => p.kill(), 60_000)
  })
}

class McpSession {
  private buf = ''
  private waiters = new Map<number, (m: Record<string, unknown>) => void>()
  private nextId = 1
  readonly proc: ChildProcessWithoutNullStreams
  constructor(as: string) {
    this.proc = spawnLink(['mcp', '--as', as])
    this.proc.stdout.on('data', (d: Buffer) => {
      this.buf += d.toString('utf8')
      let i: number
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 1)
        const m = JSON.parse(line) as Record<string, unknown>
        this.waiters.get(m.id as number)?.(m)
      }
    })
  }
  call(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++
    return new Promise((resolve) => {
      this.waiters.set(id, resolve)
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n')
    })
  }
  async tool(name: string, args: Record<string, unknown> = {}): Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }> {
    const r = await this.call('tools/call', { name, arguments: args })
    return r.result as { structuredContent?: Record<string, unknown>; isError?: boolean }
  }
  close(): void {
    this.proc.stdin.end()
  }
}

const profileFile = (name: string, f: string): string => join(home, 'hosts', name, f)

run('baguette-link (Go) ↔ link server (TS)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bg-e2e-'))
    home = join(dir, 'link-home')
    main = await makeHost('main-pc', [tab('s1', 'B', 'personal'), tab('s2', '科研', 'account')])
    idle = await makeHost('idle-pc', [tab('i1', 'idle claude', 'personal')])
  })

  afterAll(async () => {
    await main.server.stop()
    await idle.server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('pairs (after one wrong code) and stores pins + token privately', async () => {
    const r = await runLink(['pair', '--host', `127.0.0.1:${main.port}`, '--name', 'e2e-vm', '--no-register'], main, true)
    expect(r.out).toContain('Wrong code')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Paired with main-pc as "baguette"')
    const cfg = JSON.parse(readFileSync(profileFile('baguette', 'config.json'), 'utf8')) as Record<string, unknown>
    expect(cfg.server_fingerprint).toBe(main.server.status().fingerprint)
    const token = readFileSync(profileFile('baguette', 'token'), 'utf8').trim()
    expect(token).toMatch(/^bgl_/)
    expect(r.out).not.toContain(token)
    expect(main.store.list().map((d) => d.name)).toEqual(['e2e-vm'])
  }, 60_000)

  it('drives MCP: nothing visible until allowed, then send → get_result; 科研 only once ticked', async () => {
    const s = new McpSession('baguette')
    try {
      const init = (await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } }))
        .result as Record<string, unknown>
      expect((init.serverInfo as { name: string }).name).toBe('baguette')
      expect(init.instructions).toContain('main-pc')
      s.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      expect((await s.tool('list_tabs')).structuredContent).toEqual({ host: 'main-pc', tabs: [] })

      main.store.setAllowed(main.store.list()[0].id, ['claude:personal'])
      const tabs = (await s.tool('list_tabs')).structuredContent!.tabs as { tab: string }[]
      expect(tabs.map((t) => t.tab)).toEqual(['s1'])

      const sent = (await s.tool('send', { tab: 's1', prompt: 'hello from the VM' })).structuredContent!
      let res: Record<string, unknown> = {}
      for (let i = 0; i < 50; i++) {
        res = (await s.tool('get_result', { task_id: sent.task_id })).structuredContent!
        if (res.status === 'done') break
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(res).toMatchObject({ status: 'done', result: 'main-pc answers: hello from the VM' })
      expect((await s.tool('send', { tab: 's2', prompt: 'x' })).isError).toBe(true)
      main.store.setAllowed(main.store.list()[0].id, ['claude:personal', 'claude:account'])
      expect(((await s.tool('list_tabs')).structuredContent!.tabs as { tab: string }[]).map((t) => t.tab)).toEqual(['s1', 's2'])
      main.store.setAllowed(main.store.list()[0].id, ['claude:personal'])
      expect(((await s.tool('tail', { tab: 's1', n: 3 })).structuredContent!.lines as string[]).length).toBe(3)
    } finally {
      s.close()
    }
  }, 60_000)

  it('pairs the same node with a second baguette, each its own MCP server', async () => {
    const r = await runLink(['pair', '--host', `127.0.0.1:${idle.port}`, '--name', 'e2e-vm', '--no-register'], idle)
    expect(r.code).toBe(0)
    expect(r.out).toContain('as "baguette-idle-pc"')
    expect(r.out).toContain('--as baguette-idle-pc')
    idle.store.setAllowed(idle.store.list()[0].id, ['claude:personal'])

    const a = new McpSession('baguette')
    const b = new McpSession('baguette-idle-pc')
    try {
      expect((await a.tool('list_tabs')).structuredContent).toMatchObject({ host: 'main-pc', tabs: [{ tab: 's1' }] })
      expect((await b.tool('list_tabs')).structuredContent).toMatchObject({ host: 'idle-pc', tabs: [{ tab: 'i1' }] })
      const sent = (await b.tool('send', { tab: 'i1', prompt: 'ping' })).structuredContent!
      await new Promise((r) => setTimeout(r, 50))
      expect((await b.tool('get_result', { task_id: sent.task_id })).structuredContent).toMatchObject({ result: 'idle-pc answers: ping' })
      // A task id from one baguette means nothing to the other.
      expect((await a.tool('get_result', { task_id: sent.task_id })).isError).toBe(true)
    } finally {
      a.close()
      b.close()
    }
    // With two pairings, `mcp` must be told which.
    const bare = await runLink(['mcp'])
    expect(bare.code).not.toBe(0)
    expect(bare.out).toContain('--as')
  }, 60_000)

  it('status reports every pairing and never prints a token', async () => {
    const r = await runLink(['status'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('[baguette]')
    expect(r.out).toContain('[baguette-idle-pc]')
    expect(r.out.match(/Connection:\s+OK/g)?.length).toBe(2)
    for (const p of ['baguette', 'baguette-idle-pc']) expect(r.out).not.toContain(readFileSync(profileFile(p, 'token'), 'utf8').trim())
  }, 30_000)

  it('revoking on one baguette refuses only that one', async () => {
    const a = new McpSession('baguette')
    const b = new McpSession('baguette-idle-pc')
    try {
      expect((await a.call('ping')).result).toBeDefined()
      main.server.revoke(main.store.list()[0].id)
      expect(((await a.call('ping')).error as { code: number }).code).toBe(-32001)
      expect((await b.call('ping')).result).toBeDefined()
    } finally {
      a.close()
      b.close()
    }
    expect((await runLink(['status', '--as', 'baguette'])).out).toContain('REFUSED')
  }, 60_000)

  it('unpair --as removes just that pairing', async () => {
    const r = await runLink(['unpair', '--as', 'baguette-idle-pc'])
    expect(r.code).toBe(0)
    expect(idle.store.list()).toEqual([])
    expect(existsSync(profileFile('baguette-idle-pc', 'config.json'))).toBe(false)
    expect(existsSync(profileFile('baguette', 'config.json'))).toBe(true)
  }, 30_000)
})
