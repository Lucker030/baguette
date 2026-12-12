import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSelfSigned } from './link-cert'
import { LinkMcp } from './link-mcp'
import { CompetitionGuard } from './link-policy'
import { LinkServer } from './link-server'
import { LinkStore } from './link-store'
import { LinkTaskQueue } from './link-tasks'

// The real baguette-link binary (Go, /link) against the real link server:
// proves the two implementations of docs/link-protocol.md agree — CPace
// bytes, TLS pinning both ways, tokens, MCP framing. Runs when
// BAGUETTE_LINK_BIN points at a built binary (CI builds one first);
// skipped otherwise so a machine without Go still runs the rest.

const BIN = process.env.BAGUETTE_LINK_BIN ?? ''
const run = BIN && existsSync(BIN) ? describe : describe.skip

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const plain = { seal: (s: string) => ({ enc: 'plain' as const, data: s }), open: (v: unknown) => (v as { data?: string })?.data ?? null }

let dir: string
let home: string
let server: LinkServer
let store: LinkStore
let port: number

function spawnLink(args: string[]): ChildProcessWithoutNullStreams {
  return spawn(BIN, args, { env: { ...process.env, BAGUETTE_LINK_HOME: home, PATH: '' }, stdio: 'pipe' })
}

/** Run to exit, answering prompts with `answer(text so far)`. */
function runLink(args: string[], answer?: (out: string) => string | undefined): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawnLink(args)
    let out = ''
    let answered = 0
    const onData = (d: Buffer): void => {
      out += d.toString('utf8')
      const prompts = out.split('Enter the code:').length - 1
      if (answer && prompts > answered) {
        answered = prompts
        const a = answer(out)
        if (a !== undefined) p.stdin.write(`${a}\n`)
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
  constructor() {
    this.proc = spawnLink(['mcp'])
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

run('baguette-link (Go) ↔ link server (TS)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bg-e2e-'))
    home = join(dir, 'link-home')
    store = new LinkStore(join(dir, 'link.json'), plain, quiet)
    const identity = store.serverIdentity(() => generateSelfSigned('baguette-e2e'))
    const queue = new LinkTaskQueue(
      { quietFor: () => Infinity, check: () => 'ok', run: async (_t, p) => ({ result: `answer to: ${p}`, settled: true }) },
      { sleep: async () => {} }
    )
    const mcp = new LinkMcp({
      source: {
        tabs: () => [
          { id: 's1', name: 'B', provider: 'claude', accountId: 'personal', accountLabel: 'Personal', exited: false, active: false },
          { id: 's2', name: '科研', provider: 'claude', accountId: 'account', accountLabel: '科研', exited: false, active: false }
        ],
        tail: async (_id, n) => Array.from({ length: n }, (_, i) => `l${i}`)
      },
      guard: new CompetitionGuard(() => undefined),
      queue,
      version: 'e2e',
      audit: () => {}
    })
    server = new LinkServer({ store, identity, mcp, queue, version: 'e2e', hostname: 'e2e-host', audit: () => {}, log: quiet })
    port = await server.start({ address: '127.0.0.1' }, 0)
    // Approve as soon as the code checks out, as the user would.
    server.on('changed', () => {
      for (const r of server.pairing.list()) if (r.state === 'awaiting_approval') server.pairing.approve(r.id)
    })
  })

  afterAll(async () => {
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('pairs (after one wrong code) and stores pins + token privately', async () => {
    let tries = 0
    const r = await runLink(['pair', '--host', `127.0.0.1:${port}`, '--name', 'e2e-vm', '--no-register'], () => {
      tries++
      const code = server.pairing.list().find((x) => x.state === 'code')!.code
      return tries === 1 ? (code === '000000' ? '000001' : '000000') : code
    })
    expect(r.out).toContain('Wrong code')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Paired with e2e-host')
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(cfg.server_fingerprint).toBe(server.status().fingerprint)
    const token = readFileSync(join(home, 'token'), 'utf8').trim()
    expect(token).toMatch(/^bgl_/)
    expect(r.out).not.toContain(token)
    expect(store.list().map((d) => d.name)).toEqual(['e2e-vm'])
  }, 60_000)

  it('drives MCP: nothing visible until allowed, then send → get_result; competition tab never', async () => {
    const s = new McpSession()
    try {
      const init = (await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } }))
        .result as Record<string, unknown>
      expect((init.serverInfo as { name: string }).name).toBe('baguette')
      s.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      expect((await s.tool('list_tabs')).structuredContent).toEqual({ tabs: [] })

      store.setAllowed(store.list()[0].id, ['claude:personal', 'claude:account'])
      const tabs = (await s.tool('list_tabs')).structuredContent!.tabs as { tab: string }[]
      expect(tabs.map((t) => t.tab)).toEqual(['s1'])

      const sent = (await s.tool('send', { tab: 's1', prompt: 'hello from the VM' })).structuredContent!
      let res: Record<string, unknown> = {}
      for (let i = 0; i < 50; i++) {
        res = (await s.tool('get_result', { task_id: sent.task_id })).structuredContent!
        if (res.status === 'done') break
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(res).toMatchObject({ status: 'done', result: 'answer to: hello from the VM' })
      expect((await s.tool('send', { tab: 's2', prompt: 'x' })).isError).toBe(true)
      expect(((await s.tool('tail', { tab: 's1', n: 3 })).structuredContent!.lines as string[]).length).toBe(3)
    } finally {
      s.close()
    }
  }, 60_000)

  it('status reports the connection and never prints the token', async () => {
    const r = await runLink(['status'])
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/Connection:\s+OK/)
    expect(r.out).not.toContain(readFileSync(join(home, 'token'), 'utf8').trim())
  }, 30_000)

  it('after revoking in the GUI the very next call is refused', async () => {
    const s = new McpSession()
    try {
      expect((await s.call('ping')).result).toBeDefined()
      server.revoke(store.list()[0].id)
      const r = await s.call('ping')
      expect((r.error as { code: number }).code).toBe(-32001)
    } finally {
      s.close()
    }
    expect((await runLink(['status'])).out).toContain('REFUSED')
  }, 60_000)
})
