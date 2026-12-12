import { EventEmitter } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { cpaceFinish, cpaceStart, macEqual, newPairingCode, pairMac } from './lan-crypto'

// Pairing of a baguette-link device (docs/link-protocol.md §5). Pure state
// machine — no sockets, no Electron — driven by link-server.ts and the GUI.
//
// The code is the CPace password; the session id binds both TLS certificate
// fingerprints as THIS side saw them, so a relay in the middle (which has to
// show its own certificate on each leg) can't make the two sides agree.

export const PAIR_CODE_MS = 120_000
export const PAIR_APPROVE_MS = 5 * 60_000
export const PAIR_ATTEMPTS = 5
export const MAX_OPEN_REQUESTS = 4
/** A finished request (approved/denied/locked/expired) stays visible this long. */
const KEEP_FINISHED_MS = 60_000

export type PairState = 'code' | 'awaiting_approval' | 'approved' | 'denied' | 'locked' | 'expired' | 'collected'

export interface PairRequest {
  id: string
  deviceName: string
  clientFp: string
  ip: string
  code: string
  nonce: Buffer
  state: PairState
  attempts: number
  createdAt: number
  expiresAt: number
  /** After a correct code: approval deadline. */
  approveBy?: number
  /** Set on approval; handed out once by wait(). */
  grant?: { deviceId: string; token: string }
  finishedAt?: number
  isk?: Buffer
}

/** What the GUI may show (never the ISK or token). */
export interface PairRequestView {
  id: string
  deviceName: string
  clientFp: string
  ip: string
  code: string
  state: PairState
  attempts: number
  expiresAt: number
  approveBy?: number
}

export class PairError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function lv(...parts: (Uint8Array | string)[]): Buffer {
  const out: Buffer[] = []
  for (const p of parts) {
    const b = typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p)
    const l = Buffer.alloc(4)
    l.writeUInt32BE(b.length)
    out.push(l, b)
  }
  return Buffer.concat(out)
}

/** §5.2 sid. Fingerprints are lowercase hex; the raw 32 bytes go in. */
export function linkSid(nonce: Uint8Array, serverFp: string, clientFp: string): Buffer {
  return createHash('sha256')
    .update(lv('baguette-link-v1-sid', nonce, Buffer.from(serverFp, 'hex'), Buffer.from(clientFp, 'hex')))
    .digest()
}

export interface PairingDeps {
  /** Issue the device: store it (hash only) and return its id + token. */
  grant(req: { deviceName: string; clientFp: string; ip: string }): { deviceId: string; token: string }
  serverFp(): string
  now?: () => number
}

export class LinkPairing extends EventEmitter {
  private reqs = new Map<string, PairRequest>()
  private readonly now: () => number

  constructor(private readonly deps: PairingDeps) {
    super()
    this.now = deps.now ?? Date.now
  }

  /** Everything the GUI lists (pending ones and recently finished ones). */
  list(): PairRequestView[] {
    this.sweep()
    return [...this.reqs.values()].map((r) => ({
      id: r.id,
      deviceName: r.deviceName,
      clientFp: r.clientFp,
      ip: r.ip,
      code: r.state === 'code' ? r.code : '',
      state: r.state,
      attempts: r.attempts,
      expiresAt: r.expiresAt,
      approveBy: r.approveBy
    }))
  }

  start(deviceName: string, clientFp: string, ip: string): { request_id: string; nonce: string; expires_at: number } {
    this.sweep()
    // Control characters would garble the GUI and the audit log.
    // eslint-disable-next-line no-control-regex
    const name = deviceName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60)
    if (!name) throw new PairError(400, 'device_name is required')
    if (!/^[0-9a-f]{64}$/.test(clientFp)) throw new PairError(400, 'a client certificate is required')
    // One open request per certificate: a retry replaces the earlier one.
    for (const r of this.reqs.values()) {
      if (r.clientFp === clientFp && this.open(r)) this.end(r, 'expired')
    }
    if ([...this.reqs.values()].filter((r) => this.open(r)).length >= MAX_OPEN_REQUESTS) {
      throw new PairError(429, 'too many pairing requests are open; try again later')
    }
    const now = this.now()
    const r: PairRequest = {
      id: randomUUID(),
      deviceName: name,
      clientFp,
      ip,
      code: newPairingCode(),
      nonce: randomBytes(16),
      state: 'code',
      attempts: 0,
      createdAt: now,
      expiresAt: now + PAIR_CODE_MS
    }
    this.reqs.set(r.id, r)
    this.emit('request', this.list().find((v) => v.id === r.id))
    this.emit('changed')
    return { request_id: r.id, nonce: r.nonce.toString('base64'), expires_at: r.expiresAt }
  }

  /** §5.3 step 3: the device's CPace share in, ours + our confirmation out. */
  finish(id: unknown, shareB64: unknown, clientFp: string): { share: string; confirm: string } {
    const r = this.mustGet(id, clientFp)
    if (r.state !== 'code') throw new PairError(409, `request is ${r.state}`)
    this.failedAttempt(r) // counted up front; a correct confirm doesn't refund it, it just finishes
    const share = typeof shareB64 === 'string' ? Buffer.from(shareB64, 'base64') : Buffer.alloc(0)
    if (share.length !== 32) throw new PairError(400, 'share must be 32 bytes')
    const sid = linkSid(r.nonce, this.deps.serverFp(), r.clientFp)
    const mine = cpaceStart(r.code, sid)
    let isk: Buffer
    try {
      isk = cpaceFinish(mine, share, sid, share, mine.share)
    } catch {
      throw new PairError(400, 'invalid share')
    }
    r.isk = isk
    return { share: Buffer.from(mine.share).toString('base64'), confirm: pairMac(isk, 'responder', r.id).toString('base64') }
  }

  /** §5.3 step 5: the device proves it derived the same key. */
  confirm(id: unknown, macB64: unknown, clientFp: string): { status: 'awaiting_approval' } {
    const r = this.mustGet(id, clientFp)
    if (r.state !== 'code' || !r.isk) throw new PairError(409, `request is ${r.state}`)
    const mac = typeof macB64 === 'string' ? Buffer.from(macB64, 'base64') : Buffer.alloc(0)
    if (!macEqual(mac, pairMac(r.isk, 'initiator', r.id))) {
      r.isk = undefined
      // finish() already counted this attempt; the lock check there covers it.
      if (r.attempts >= PAIR_ATTEMPTS) this.end(r, 'locked')
      this.emit('changed')
      throw new PairError(403, 'wrong pairing code')
    }
    r.state = 'awaiting_approval'
    r.approveBy = this.now() + PAIR_APPROVE_MS
    this.emit('changed')
    return { status: 'awaiting_approval' }
  }

  approve(id: string): void {
    const r = this.reqs.get(id)
    if (!r || r.state !== 'awaiting_approval') throw new PairError(409, 'nothing to approve (code not verified yet, or already finished)')
    // Leave 'awaiting_approval' BEFORE granting: grant() stores the device and
    // fires 'changed', and a listener that approves whatever is awaiting must
    // not see this request still awaiting (it would be granted twice).
    r.state = 'approved'
    try {
      r.grant = this.deps.grant({ deviceName: r.deviceName, clientFp: r.clientFp, ip: r.ip })
    } catch (e) {
      r.state = 'awaiting_approval'
      throw e
    }
    this.end(r, 'approved')
  }

  deny(id: string): void {
    const r = this.reqs.get(id)
    if (r && this.open(r)) this.end(r, 'denied')
  }

  /** Current status for the long poll; hands the token out exactly once. */
  poll(id: unknown, clientFp: string): Record<string, unknown> {
    this.sweep()
    const r = typeof id === 'string' ? this.reqs.get(id) : undefined
    if (!r) return { status: 'expired' }
    if (r.clientFp !== clientFp) throw new PairError(403, 'client certificate changed')
    switch (r.state) {
      case 'code':
      case 'awaiting_approval':
        return { status: 'pending' }
      case 'approved': {
        const g = r.grant!
        r.grant = undefined
        r.state = 'collected'
        this.emit('changed')
        return { status: 'approved', device_id: g.deviceId, token: g.token }
      }
      case 'collected':
        return { status: 'expired' }
      default:
        return { status: r.state }
    }
  }

  /** Resolves when the request leaves the pending states or after `ms`. */
  async wait(id: unknown, clientFp: string, ms = 25_000): Promise<Record<string, unknown>> {
    const first = this.poll(id, clientFp)
    if (first.status !== 'pending') return first
    await new Promise<void>((resolve) => {
      const settled = (): boolean => {
        const r = typeof id === 'string' ? this.reqs.get(id) : undefined
        return !r || !this.open(r) || this.expiredNow(r)
      }
      const done = (): void => {
        clearTimeout(t)
        clearInterval(iv)
        this.off('changed', onChange)
        resolve()
      }
      const onChange = (): void => {
        if (settled()) done()
      }
      const t = setTimeout(done, ms)
      // Expiry has no event of its own; check for it now and then.
      const iv = setInterval(onChange, 250)
      this.on('changed', onChange)
    })
    return this.poll(id, clientFp)
  }

  private open(r: PairRequest): boolean {
    return r.state === 'code' || r.state === 'awaiting_approval'
  }

  private expiredNow(r: PairRequest): boolean {
    const now = this.now()
    return (r.state === 'code' && now > r.expiresAt) || (r.state === 'awaiting_approval' && now > (r.approveBy ?? 0))
  }

  private failedAttempt(r: PairRequest): void {
    r.attempts++
    if (r.attempts > PAIR_ATTEMPTS) {
      this.end(r, 'locked')
      throw new PairError(423, 'too many wrong codes; this request is locked')
    }
  }

  private mustGet(id: unknown, clientFp: string): PairRequest {
    this.sweep()
    const r = typeof id === 'string' ? this.reqs.get(id) : undefined
    if (!r) throw new PairError(404, 'no such pairing request')
    if (r.clientFp !== clientFp) {
      this.end(r, 'denied')
      throw new PairError(403, 'client certificate changed')
    }
    if (r.state === 'expired') throw new PairError(410, 'pairing code expired')
    if (r.state === 'locked') throw new PairError(423, 'too many wrong codes; this request is locked')
    return r
  }

  private end(r: PairRequest, state: PairState): void {
    r.state = state
    r.finishedAt = this.now()
    r.isk = undefined
    this.emit('changed')
  }

  private sweep(): void {
    const now = this.now()
    let changed = false
    for (const r of this.reqs.values()) {
      if (this.open(r) && this.expiredNow(r)) {
        r.state = 'expired'
        r.finishedAt = now
        r.isk = undefined
        changed = true
      }
      if (!this.open(r) && r.finishedAt !== undefined && now - r.finishedAt > KEEP_FINISHED_MS) {
        this.reqs.delete(r.id)
        changed = true
      }
    }
    if (changed) this.emit('changed')
  }
}
