import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { fingerprintOfDer } from './link-cert'
import { LinkPairing, PairError } from './link-pairing'
import type { LinkMcp, McpContext } from './link-mcp'
import type { LinkDevice, LinkServerIdentity, LinkStore } from './link-store'
import type { LinkTaskQueue } from './link-tasks'
import type { LanCandidate } from './net-iface'

// The HTTPS endpoint baguette-link devices talk to (docs/link-protocol.md
// §2–§6): pairing, ping/unpair and the MCP endpoint, TLS 1.3 with a client
// certificate on every connection. No Electron imports, so tests can run it
// on 127.0.0.1 against a real TLS client.

export const LINK_PORT = 47620
export const PROTOCOL_VERSION = 1
export const MIN_PROTOCOL_VERSION = 1
const MAX_BODY = 1024 * 1024
const PROTO_HEADER = 'x-baguette-link-protocol'

export interface LinkServerDeps {
  store: LinkStore
  identity: LinkServerIdentity
  mcp: LinkMcp
  queue: LinkTaskQueue
  version: string
  hostname: string
  audit(entry: Record<string, unknown>): void
  log: { info(m: string): void; warn(m: string): void }
}

export interface RecentCall {
  at: number
  device: string
  tool: string
  status: string
}

export interface LinkServerStatus {
  running: boolean
  address?: string
  port?: number
  fingerprint: string
  connections: number
  recent: RecentCall[]
  error?: string
}

class HttpFail extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>
  ) {
    super(String(body.error ?? status))
  }
}

export class LinkServer extends EventEmitter {
  readonly pairing: LinkPairing
  private server: Server | null = null
  private sockets = new Set<TLSSocket>()
  private bound: { address: string; port: number } | null = null
  private recent: RecentCall[] = []
  private lastError = ''

  constructor(private readonly deps: LinkServerDeps) {
    super()
    this.pairing = new LinkPairing({
      serverFp: () => deps.identity.fingerprint,
      grant: (r) => {
        const { device, token } = deps.store.add(r.deviceName, r.clientFp, r.ip)
        deps.audit({ event: 'pair_approved', device: { id: device.id, name: device.name }, ip: r.ip })
        this.emit('changed')
        return { deviceId: device.id, token }
      }
    })
    this.pairing.on('changed', () => this.emit('changed'))
    this.pairing.on('request', (r) => this.emit('pair-request', r))
  }

  async start(iface: Pick<LanCandidate, 'address'>, port = LINK_PORT): Promise<number> {
    await this.stop()
    const server = createServer(
      {
        cert: this.deps.identity.certPem,
        key: this.deps.identity.keyPem,
        minVersion: 'TLSv1.3',
        // Ask every client for its certificate but let the handler decide:
        // pairing accepts any self-signed one, everything else is pinned.
        requestCert: true,
        rejectUnauthorized: false
      },
      (req, res) => void this.handle(req, res)
    )
    server.on('secureConnection', (s: TLSSocket) => {
      this.sockets.add(s)
      s.on('close', () => {
        this.sockets.delete(s)
        this.emit('changed')
      })
      this.emit('changed')
    })
    server.on('tlsClientError', (e) => this.deps.log.warn(`link: TLS client error: ${e.message}`))
    // A request can wait up to 25 s (pair/wait); keep-alive sockets idle out.
    server.keepAliveTimeout = 60_000
    server.headersTimeout = 30_000
    const actual = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, iface.address, () => {
        server.off('error', reject)
        const a = server.address()
        resolve(typeof a === 'object' && a ? a.port : port)
      })
    }).catch((e: Error) => {
      this.lastError = e.message
      throw e
    })
    this.server = server
    this.bound = { address: iface.address, port: actual }
    this.lastError = ''
    this.deps.log.info(`link: listening on https://${iface.address}:${actual} (fp ${this.deps.identity.fingerprint.slice(0, 16)}…)`)
    this.emit('changed')
    return actual
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = null
    this.bound = null
    for (const sock of this.sockets) sock.destroy()
    this.sockets.clear()
    if (s) await new Promise<void>((r) => s.close(() => r()))
    this.deps.store.flush()
    this.emit('changed')
  }

  status(): LinkServerStatus {
    return {
      running: !!this.server,
      address: this.bound?.address,
      port: this.bound?.port,
      fingerprint: this.deps.identity.fingerprint,
      connections: this.sockets.size,
      recent: [...this.recent],
      ...(this.lastError ? { error: this.lastError } : {})
    }
  }

  setError(msg: string): void {
    this.lastError = msg
    this.emit('changed')
  }

  /**
   * Revoke: delete the device, drop its queued tasks, cut its connections
   * now. `spare` is the socket of an unpair request, closed once its 204
   * has been written rather than mid-reply.
   */
  revoke(id: string, spare?: TLSSocket): boolean {
    const d = this.deps.store.get(id)
    if (!d) return false
    this.deps.store.remove(id)
    this.deps.queue.forgetDevice(id)
    for (const s of this.sockets) {
      const raw = s.getPeerCertificate()?.raw
      if (s !== spare && raw && fingerprintOfDer(raw) === d.clientFp) s.destroy()
    }
    this.deps.audit({ event: 'revoked', device: { id: d.id, name: d.name } })
    this.emit('changed')
    return true
  }

  private noteCall(device: LinkDevice, tool: string, status: string): void {
    this.recent.unshift({ at: Date.now(), device: device.name, tool, status })
    this.recent.length = Math.min(this.recent.length, 20)
    this.emit('changed')
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sock = req.socket as TLSSocket
    const ip = (sock.remoteAddress ?? '').replace(/^::ffff:/, '')
    const raw = sock.getPeerCertificate?.()?.raw
    const clientFp = raw ? fingerprintOfDer(raw) : ''
    const send = (status: number, body?: unknown): void => {
      res.setHeader(PROTO_HEADER, String(PROTOCOL_VERSION))
      if (body === undefined) {
        res.writeHead(status).end()
        return
      }
      const data = Buffer.from(JSON.stringify(body), 'utf8')
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, 'cache-control': 'no-store' }).end(data)
    }
    const path = (req.url ?? '/').split('?')[0]
    try {
      if (req.method === 'GET' && path === '/link/v1/hello') {
        return send(200, {
          name: 'baguette',
          hostname: this.deps.hostname,
          app_version: this.deps.version,
          protocol_version: PROTOCOL_VERSION,
          min_protocol_version: MIN_PROTOCOL_VERSION
        })
      }
      this.checkProtocol(req)
      if (path.startsWith('/link/v1/pair/')) {
        if (req.method !== 'POST') throw new HttpFail(405, { error: 'method_not_allowed' })
        if (!clientFp) throw new HttpFail(400, { error: 'a client certificate is required' })
        const body = await readJson(req)
        switch (path) {
          case '/link/v1/pair/start': {
            const out = this.pairing.start(String(body.device_name ?? ''), clientFp, ip)
            this.deps.audit({ event: 'pair_start', device: { name: String(body.device_name ?? '').slice(0, 60) }, ip, request_id: out.request_id })
            return send(200, out)
          }
          case '/link/v1/pair/finish':
            return send(200, this.pairing.finish(body.request_id, body.share, clientFp))
          case '/link/v1/pair/confirm':
            try {
              return send(200, this.pairing.confirm(body.request_id, body.confirm, clientFp))
            } catch (e) {
              this.deps.audit({ event: 'pair_wrong_code', ip, request_id: String(body.request_id ?? '') })
              throw e
            }
          case '/link/v1/pair/wait':
            return send(200, await this.pairing.wait(body.request_id, clientFp))
          default:
            throw new HttpFail(404, { error: 'not_found' })
        }
      }
      // Everything else: a paired device, by certificate AND token.
      const device = this.authenticate(req, clientFp, ip)
      if (path === '/link/v1/ping' && req.method === 'GET') {
        return send(200, { ok: true, device_id: device.id, server_time: new Date().toISOString() })
      }
      if (path === '/link/v1/unpair' && req.method === 'POST') {
        this.deps.audit({ event: 'unpair', device: { id: device.id, name: device.name }, ip })
        this.revoke(device.id, sock)
        res.on('finish', () => sock.end())
        return send(204)
      }
      if (path === '/mcp') {
        if (req.method !== 'POST') throw new HttpFail(405, { error: 'method_not_allowed' })
        const msg = await readJson(req, true)
        const ctx: McpContext = { device: { id: device.id, name: device.name, allowed: device.allowed }, ip }
        const reply = await this.deps.mcp.handle(msg, ctx)
        const m = msg as { method?: unknown; params?: { name?: unknown } }
        if (m && m.method === 'tools/call') {
          const isErr = !!(reply?.result as { isError?: boolean } | undefined)?.isError
          this.noteCall(device, String(m.params?.name ?? '?'), isErr ? 'error' : 'ok')
        }
        if (!reply) return send(202)
        return send(200, reply)
      }
      throw new HttpFail(404, { error: 'not_found' })
    } catch (e) {
      if (e instanceof HttpFail) return send(e.status, e.body)
      if (e instanceof PairError) return send(e.status, { error: e.message })
      this.deps.log.warn(`link: ${req.method} ${path}: ${(e as Error).message}`)
      return send(500, { error: 'internal' })
    }
  }

  private checkProtocol(req: IncomingMessage): void {
    const v = Number(req.headers[PROTO_HEADER])
    if (!Number.isInteger(v) || v < MIN_PROTOCOL_VERSION || v > PROTOCOL_VERSION) {
      throw new HttpFail(426, { error: 'protocol_mismatch', server_protocol: PROTOCOL_VERSION, min_protocol: MIN_PROTOCOL_VERSION })
    }
  }

  private authenticate(req: IncomingMessage, clientFp: string, ip: string): LinkDevice {
    const auth = req.headers.authorization ?? ''
    const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? ''
    const device = this.deps.store.authenticate(clientFp, token)
    if (!device) {
      this.deps.audit({ event: 'auth_fail', ip, reason: !token ? 'no_token' : !clientFp ? 'no_cert' : 'mismatch' })
      throw new HttpFail(401, { error: 'unauthorized' })
    }
    this.deps.store.touch(device.id, ip)
    return device
  }
}

async function readJson(req: IncomingMessage, any = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_BODY) throw new HttpFail(413, { error: 'body too large' })
    chunks.push(c as Buffer)
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (!any && (!v || typeof v !== 'object' || Array.isArray(v))) throw new Error('not an object')
    return v as Record<string, unknown>
  } catch {
    throw new HttpFail(400, { error: 'invalid JSON body' })
  }
}
