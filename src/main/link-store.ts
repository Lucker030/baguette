import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from './atomic-write'

// baguette-link devices and the link server's certificate, in
// userData/link.json. Kept apart from lan.json on purpose: link devices are
// a different trust level from paired PCs (they see only the accounts ticked
// for them), and nothing here should be able to leak into the PC-to-PC
// permission model or the other way round.
//
// Tokens are never stored, only sha256(token). The server's private key is
// sealed with the OS store (safeStorage) by the caller-supplied seal().

export interface LinkDevice {
  id: string
  name: string
  /** Client certificate fingerprint (lowercase hex). */
  clientFp: string
  /** sha256(token), hex. */
  tokenHash: string
  /** accountKey()s this device may use; empty = nothing. */
  allowed: string[]
  pairedAt: number
  lastSeen: number
  lastIp: string
}

export interface LinkServerIdentity {
  certPem: string
  keyPem: string
  fingerprint: string
}

export interface Sealer {
  seal(s: string): { enc: 'os' | 'plain'; data: string }
  open(v: unknown): string | null
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function newToken(): string {
  return `bgl_${randomBytes(32).toString('base64url')}`
}

function hexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function readDevice(v: unknown): LinkDevice | null {
  if (!v || typeof v !== 'object') return null
  const d = v as Record<string, unknown>
  if (typeof d.id !== 'string' || typeof d.clientFp !== 'string' || typeof d.tokenHash !== 'string') return null
  if (!/^[0-9a-f]{64}$/.test(d.clientFp) || !/^[0-9a-f]{64}$/.test(d.tokenHash)) return null
  return {
    id: d.id,
    name: typeof d.name === 'string' ? d.name.slice(0, 60) : d.id,
    clientFp: d.clientFp,
    tokenHash: d.tokenHash,
    allowed: Array.isArray(d.allowed) ? d.allowed.filter((x): x is string => typeof x === 'string' && /^[a-z]+:[\w.-]+$/.test(x)) : [],
    pairedAt: typeof d.pairedAt === 'number' ? d.pairedAt : 0,
    lastSeen: typeof d.lastSeen === 'number' ? d.lastSeen : 0,
    lastIp: typeof d.lastIp === 'string' ? d.lastIp : ''
  }
}

export class LinkStore {
  private devices: LinkDevice[] = []
  private identity: LinkServerIdentity | null = null
  private dirty = false
  private saveTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly file: string,
    private readonly sealer: Sealer,
    private readonly log: { warn(m: string): void; error(m: string): void }
  ) {
    let raw: Record<string, unknown> = {}
    try {
      raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    } catch {
      /* first run */
    }
    this.devices = Array.isArray(raw.devices) ? raw.devices.map(readDevice).filter((d): d is LinkDevice => d !== null) : []
    const s = raw.server as Record<string, unknown> | undefined
    const key = s ? sealer.open(s.key) : null
    if (s && typeof s.certPem === 'string' && typeof s.fingerprint === 'string' && key) {
      this.identity = { certPem: s.certPem, keyPem: key, fingerprint: s.fingerprint }
    } else if (s) {
      log.warn('link: server key could not be read; a new certificate will be made (paired devices must pair again)')
    }
  }

  serverIdentity(make: () => LinkServerIdentity): LinkServerIdentity {
    if (!this.identity) {
      this.identity = make()
      // A new certificate invalidates every pin the devices hold.
      if (this.devices.length) this.log.warn('link: new server certificate; existing devices must pair again')
      this.devices = []
      this.saveNow()
    }
    return this.identity
  }

  list(): LinkDevice[] {
    return this.devices.map((d) => ({ ...d, allowed: [...d.allowed] }))
  }

  get(id: string): LinkDevice | undefined {
    return this.devices.find((d) => d.id === id)
  }

  add(name: string, clientFp: string, ip: string, now = Date.now()): { device: LinkDevice; token: string } {
    // Pairing the same certificate again replaces the old record (and token).
    this.devices = this.devices.filter((d) => d.clientFp !== clientFp)
    const token = newToken()
    const device: LinkDevice = {
      id: randomUUID(),
      name,
      clientFp,
      tokenHash: hashToken(token),
      allowed: [],
      pairedAt: now,
      lastSeen: now,
      lastIp: ip
    }
    this.devices.push(device)
    this.saveNow()
    return { device, token }
  }

  remove(id: string): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter((d) => d.id !== id)
    if (this.devices.length === before) return false
    this.saveNow()
    return true
  }

  setAllowed(id: string, allowed: string[]): LinkDevice | null {
    const d = this.devices.find((x) => x.id === id)
    if (!d) return null
    d.allowed = [...new Set(allowed.filter((x) => /^[a-z]+:[\w.-]+$/.test(x)))]
    this.saveNow()
    return { ...d, allowed: [...d.allowed] }
  }

  /** The device for this certificate + token, or undefined. Both must match the same record. */
  authenticate(clientFp: string, token: string): LinkDevice | undefined {
    if (!clientFp || !token) return undefined
    const h = hashToken(token)
    const d = this.devices.find((x) => x.clientFp === clientFp)
    return d && hexEqual(d.tokenHash, h) ? d : undefined
  }

  touch(id: string, ip: string, now = Date.now()): void {
    const d = this.devices.find((x) => x.id === id)
    if (!d) return
    d.lastSeen = now
    d.lastIp = ip
    // Last-seen changes on every call: batch those writes.
    this.dirty = true
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null
        if (this.dirty) this.saveNow()
      }, 10_000)
      this.saveTimer.unref?.()
    }
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    if (this.dirty) this.saveNow()
  }

  private saveNow(): void {
    this.dirty = false
    const out = {
      version: 1,
      server: this.identity
        ? { certPem: this.identity.certPem, fingerprint: this.identity.fingerprint, key: this.sealer.seal(this.identity.keyPem) }
        : undefined,
      devices: this.devices
    }
    try {
      writeFileAtomic(this.file, JSON.stringify(out, null, 2))
    } catch (e) {
      this.log.error(`link: could not save ${this.file}: ${(e as Error).message}`)
    }
  }
}
