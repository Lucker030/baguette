import makeMdns from 'multicast-dns'
import type { RemoteInfo } from 'node:dgram'
import type { Answer } from 'dns-packet'
import { sameSubnet, type LanCandidate } from './net-iface'

// mDNS advertisement of the link server (docs/link-protocol.md §1):
// `_baguette._tcp.local` → `<host>._baguette._tcp.local` with SRV, TXT and the
// A record of the ONE interface the server is bound to. The socket joins the
// multicast group on that interface only, and queries from any other subnet
// are ignored, so the service is invisible on Tailscale / Hyper-V / the NAS
// link. Windows' own mDNS responder also holds UDP 5353; reuseAddr lets both
// listen (multicast-dns's default).

export const SERVICE = '_baguette._tcp.local'

export interface MdnsInfo {
  iface: LanCandidate
  port: number
  hostname: string
  version: string
  protocolVersion: number
  fingerprint: string
}

/** DNS labels: letters, digits and hyphens; what Windows hostnames mostly are anyway. */
export function dnsLabel(s: string): string {
  const l = s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  return l || 'baguette'
}

export function buildAnswers(info: MdnsInfo): { ptr: Answer; srv: Answer; txt: Answer; a: Answer; instance: string; host: string } {
  const label = dnsLabel(info.hostname)
  const instance = `${label}.${SERVICE}`
  const host = `${label}.local`
  return {
    instance,
    host,
    ptr: { name: SERVICE, type: 'PTR', ttl: 120, data: instance },
    srv: { name: instance, type: 'SRV', ttl: 120, data: { port: info.port, target: host, priority: 0, weight: 0 } },
    txt: {
      name: instance,
      type: 'TXT',
      ttl: 120,
      data: [
        `version=${info.version}`,
        `hostname=${info.hostname}`,
        `protocol_version=${info.protocolVersion}`,
        `fp=${info.fingerprint}`
      ].map((s) => Buffer.from(s, 'utf8'))
    },
    a: { name: host, type: 'A', ttl: 120, data: info.iface.address }
  }
}

export class LinkMdns {
  private mdns: ReturnType<typeof makeMdns> | null = null
  private announceTimer: NodeJS.Timeout | null = null

  constructor(private readonly log: { info(m: string): void; warn(m: string): void }) {}

  start(info: MdnsInfo): void {
    this.stop()
    const ans = buildAnswers(info)
    const m = makeMdns({ interface: info.iface.address, bind: '0.0.0.0', reuseAddr: true, loopback: false })
    this.mdns = m
    m.on('error', (e: Error) => this.log.warn(`link mdns: ${e.message}`))
    m.on('warning', (e: Error) => this.log.warn(`link mdns: ${e.message}`))
    m.on('query', (q, rinfo: RemoteInfo) => {
      if (!sameSubnet(rinfo.address, info.iface)) return
      const wanted = new Set<string>()
      for (const qu of q.questions ?? []) {
        const n = qu.name.toLowerCase()
        if (n === SERVICE || n === ans.instance || n === ans.host) wanted.add(n)
      }
      if (!wanted.size) return
      const answers: Answer[] = []
      if (wanted.has(SERVICE)) answers.push(ans.ptr)
      if (wanted.has(SERVICE) || wanted.has(ans.instance)) answers.push(ans.srv, ans.txt)
      const additionals: Answer[] = [ans.a]
      if (wanted.has(ans.host) && !wanted.has(SERVICE) && !wanted.has(ans.instance)) answers.push(ans.a)
      const res = { answers, additionals: answers.includes(ans.a) ? [] : additionals }
      try {
        m.respond(res)
        // Legacy unicast (RFC 6762 §6.7): a querier on another port can't
        // hear the multicast answer reliably, so answer it directly too.
        if (rinfo.port !== 5353) m.respond({ ...res, id: q.id } as never, { port: rinfo.port, address: rinfo.address })
      } catch (e) {
        this.log.warn(`link mdns: respond failed: ${(e as Error).message}`)
      }
    })
    const announce = (): void => {
      try {
        m.respond({ answers: [ans.ptr, ans.srv, ans.txt, ans.a] })
      } catch {
        /* socket not ready yet / closing */
      }
    }
    setTimeout(announce, 500)
    // Re-announce now and then so a link that missed the first one (and the
    // query) still converges without waiting for TTL expiry.
    this.announceTimer = setInterval(announce, 60_000)
    this.announceTimer.unref?.()
    this.log.info(`link mdns: advertising ${ans.instance} on ${info.iface.address}:${info.port}`)
  }

  stop(): void {
    if (this.announceTimer) clearInterval(this.announceTimer)
    this.announceTimer = null
    if (this.mdns) {
      try {
        this.mdns.destroy()
      } catch {
        /* already closed */
      }
    }
    this.mdns = null
  }
}
