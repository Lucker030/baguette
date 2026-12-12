import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { cpaceFinish, cpaceStart, pairMac } from './lan-crypto'
import { fingerprintOfDer, generateSelfSigned, type SelfSigned } from './link-cert'
import { LinkMcp } from './link-mcp'
import { linkSid } from './link-pairing'
import { CompetitionGuard } from './link-policy'
import { LinkServer } from './link-server'
import { LinkStore } from './link-store'
import { LinkTaskQueue } from './link-tasks'

// End to end over real TLS 1.3 on 127.0.0.1: what baguette-link does, done
// with node:https, against the real server, store, pairing, MCP and queue.

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const plain = { seal: (s: string) => ({ enc: 'plain' as const, data: s }), open: (v: unknown) => (v as { data?: string })?.data ?? null }

let dir: string
let server: LinkServer
let store: LinkStore
let port: number
let audits: Record<string, unknown>[]

interface Reply {
  status: number
  body: Record<string, unknown>
  serverFp: string
}

function call(
  method: string,
  path: string,
  opts: { cert?: SelfSigned; token?: string; body?: unknown; proto?: string | null } = {}
): Promise<Reply> {
  const data = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body))
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.3',
        agent: false,
        ...(opts.cert ? { cert: opts.cert.certPem, key: opts.cert.keyPem } : {}),
        headers: {
          ...(opts.proto === null ? {} : { 'x-baguette-link-protocol': opts.proto ?? '1' }),
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {})
        }
      },
      (res) => {
        const serverFp = fingerprintOfDer((res.socket as TLSSocket).getPeerCertificate().raw)
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
            serverFp
          })
        })
      }
    )
    req.on('error', reject)
    req.end(data)
  })
}

/** baguette-link's `pair`, with the code read off the "GUI" (server.pairing.list()). */
async function pair(cert: SelfSigned, opts: { approve?: boolean; wrongCode?: boolean } = {}): Promise<Reply & { token?: string; requestId: string }> {
  const start = await call('POST', '/link/v1/pair/start', { cert, body: { device_name: 'claude-vm', protocol_version: 1 } })
  expect(start.status).toBe(200)
  const id = start.body.request_id as string
  const real = server.pairing.list().find((r) => r.id === id)!.code
  const code = opts.wrongCode ? (real === '000000' ? '000001' : '000000') : real
  const sid = linkSid(Buffer.from(start.body.nonce as string, 'base64'), start.serverFp, cert.fingerprint)
  const mine = cpaceStart(code, sid)
  const fin = await call('POST', '/link/v1/pair/finish', { cert, body: { request_id: id, share: Buffer.from(mine.share).toString('base64') } })
  expect(fin.status).toBe(200)
  const theirs = Buffer.from(fin.body.share as string, 'base64')
  const isk = cpaceFinish(mine, theirs, sid, mine.share, theirs)
  const conf = await call('POST', '/link/v1/pair/confirm', { cert, body: { request_id: id, confirm: pairMac(isk, 'initiator', id).toString('base64') } })
  if (conf.status !== 200) return { ...conf, requestId: id }
  if (opts.approve !== false) server.pairing.approve(id)
  const waited = await call('POST', '/link/v1/pair/wait', { cert, body: { request_id: id } })
  return { ...waited, token: waited.body.token as string | undefined, requestId: id }
}

/** id null = a notification (no id field at all). */
const mcp = (cert: SelfSigned, token: string, method: string, params?: unknown, id: number | null = 1) =>
  call('POST', '/mcp', { cert, token, body: { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) } })

const tool = async (cert: SelfSigned, token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp(cert, token, 'tools/call', { name, arguments: args })
  return r.body.result as { structuredContent: Record<string, unknown>; isError?: boolean }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bg-link-'))
  audits = []
  store = new LinkStore(join(dir, 'link.json'), plain, quiet)
  const identity = store.serverIdentity(() => generateSelfSigned('baguette-test'))
  const queue = new LinkTaskQueue(
    { quietFor: () => Infinity, check: () => 'ok', run: async (_t, p) => ({ result: `echo: ${p}`, settled: true }) },
    { sleep: async () => {} }
  )
  const linkMcp = new LinkMcp({
    source: {
      tabs: () => [
        { id: 's1', name: 'B', provider: 'claude', accountId: 'personal', accountLabel: 'Personal', exited: false, active: false },
        { id: 's2', name: '科研', provider: 'claude', accountId: 'account', accountLabel: '科研', exited: false, active: false }
      ],
      tail: async () => ['a', 'b']
    },
    guard: new CompetitionGuard(() => undefined),
    queue,
    version: 'test',
    audit: (e) => audits.push(e)
  })
  server = new LinkServer({ store, identity, mcp: linkMcp, queue, version: 'test', hostname: 'pc', audit: (e) => audits.push(e), log: quiet })
  port = await server.start({ address: '127.0.0.1' }, 0)
})

afterEach(async () => {
  await server.stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('link server over TLS', () => {
  it('hello needs nothing and states the protocol range', async () => {
    const r = await call('GET', '/link/v1/hello', { proto: null })
    expect(r.body).toMatchObject({ name: 'baguette', protocol_version: 1, min_protocol_version: 1 })
  })

  it('pairs, then the device works through MCP: allowed tabs only, 科研 once ticked', async () => {
    const cert = generateSelfSigned('vm')
    const p = await pair(cert)
    expect(p.body.status).toBe('approved')
    expect(p.token).toMatch(/^bgl_/)
    // The store keeps only a hash.
    expect(JSON.stringify(store.list())).not.toContain(p.token!)

    // New device: sees nothing.
    expect((await tool(cert, p.token!, 'list_tabs')).structuredContent).toEqual({ host: null, tabs: [] })
    const dev = store.list()[0]
    store.setAllowed(dev.id, ['claude:personal'])
    const tabs = (await tool(cert, p.token!, 'list_tabs')).structuredContent.tabs as { tab: string }[]
    expect(tabs.map((t) => t.tab)).toEqual(['s1'])

    const sent = (await tool(cert, p.token!, 'send', { tab: 's1', prompt: 'ping' })).structuredContent
    await new Promise((r) => setTimeout(r, 10))
    expect((await tool(cert, p.token!, 'get_result', { task_id: sent.task_id })).structuredContent).toMatchObject({
      status: 'done',
      result: 'echo: ping'
    })
    expect((await tool(cert, p.token!, 'send', { tab: 's2', prompt: 'x' })).isError).toBe(true)
    store.setAllowed(dev.id, ['claude:personal', 'claude:account'])
    const both = (await tool(cert, p.token!, 'list_tabs')).structuredContent.tabs as { tab: string }[]
    expect(both.map((t) => t.tab)).toEqual(['s1', 's2'])
    expect(server.status().recent.length).toBeGreaterThan(0)
  })

  it('notifications get 202 and GET /mcp is 405', async () => {
    const cert = generateSelfSigned('vm')
    const { token } = await pair(cert)
    expect((await mcp(cert, token!, 'notifications/initialized', undefined, null)).status).toBe(202)
    expect((await call('GET', '/mcp', { cert, token })).status).toBe(405)
  })

  it('401: no token, wrong token, right token with another certificate', async () => {
    const cert = generateSelfSigned('vm')
    const { token } = await pair(cert)
    expect((await mcp(cert, token!, 'ping')).status).toBe(200)
    expect((await call('POST', '/mcp', { cert, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    expect((await mcp(cert, 'bgl_wrong', 'ping')).status).toBe(401)
    expect((await mcp(generateSelfSigned('thief'), token!, 'ping')).status).toBe(401)
    expect((await call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    expect(audits.filter((a) => a.event === 'auth_fail').length).toBe(4)
  })

  it('revoking in the GUI gives 401 on the very next call', async () => {
    const cert = generateSelfSigned('vm')
    const { token } = await pair(cert)
    expect((await call('GET', '/link/v1/ping', { cert, token })).status).toBe(200)
    server.revoke(store.list()[0].id)
    expect((await call('GET', '/link/v1/ping', { cert, token })).status).toBe(401)
  })

  it('unpair from the device removes it', async () => {
    const cert = generateSelfSigned('vm')
    const { token } = await pair(cert)
    expect((await call('POST', '/link/v1/unpair', { cert, token, body: {} })).status).toBe(204)
    expect(store.list()).toEqual([])
    expect((await call('GET', '/link/v1/ping', { cert, token })).status).toBe(401)
  })

  it('a wrong code is refused and nothing is issued', async () => {
    const r = await pair(generateSelfSigned('vm'), { wrongCode: true })
    expect(r.status).toBe(403)
    expect(store.list()).toEqual([])
    expect(audits.some((x) => x.event === 'pair_wrong_code')).toBe(true)
  })

  it('without approval, wait keeps saying pending and no device exists', async () => {
    const cert = generateSelfSigned('vm')
    const start = Date.now()
    // Shorten the long poll for the test by denying after a moment.
    const p = pair(cert, { approve: false })
    setTimeout(() => {
      const req = server.pairing.list()[0]
      if (req) server.pairing.deny(req.id)
    }, 300)
    const r = await p
    expect(r.body.status).toBe('denied')
    expect(Date.now() - start).toBeLessThan(10_000)
    expect(store.list()).toEqual([])
  })

  it('426 on a missing or unsupported protocol header', async () => {
    const r = await call('POST', '/link/v1/pair/start', { cert: generateSelfSigned('x'), body: { device_name: 'x' }, proto: '2' })
    expect(r.status).toBe(426)
    expect(r.body).toMatchObject({ error: 'protocol_mismatch', server_protocol: 1, min_protocol: 1 })
    expect((await call('GET', '/link/v1/ping', { proto: null })).status).toBe(426)
  })

  it('pairing needs a client certificate', async () => {
    expect((await call('POST', '/link/v1/pair/start', { body: { device_name: 'x' } })).status).toBe(400)
  })

  it('serves only TLS 1.3', async () => {
    const err = await new Promise<Error | null>((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/link/v1/hello', rejectUnauthorized: false, maxVersion: 'TLSv1.2', agent: false }, (res) => {
        res.resume()
        resolve(null)
      })
      req.on('error', resolve)
      req.end()
    })
    expect(err).not.toBeNull()
  })
})
