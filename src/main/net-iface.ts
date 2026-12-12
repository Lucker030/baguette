import os from 'node:os'

// Which network interface the LAN-facing servers (lan.ts, link-server.ts)
// listen on. Never 0.0.0.0: on the user's PCs that would also expose them on
// Tailscale (100.64.0.0/10), Hyper-V's virtual switch and a direct NAS link.
// The user picks one in 內網裝置; "auto" takes a private (RFC 1918) address,
// preferring 192.168/16, then 10/8, then 172.16/12 — the home LAN is
// 192.168.0.x while 10.0.0.x is a point-to-point NAS cable and 172.x is
// Hyper-V (verified on the main PC).

export interface LanCandidate {
  name: string
  address: string
  netmask: string
  cidr: string
}

function octets(ip: string): number[] | null {
  const p = ip.split('.').map(Number)
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null
}

function toInt(ip: string): number | null {
  const o = octets(ip)
  return o ? ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0 : null
}

/** 0 = 192.168, 1 = 10, 2 = 172.16–31, -1 = not private. */
export function privateRank(ip: string): number {
  const o = octets(ip)
  if (!o) return -1
  if (o[0] === 192 && o[1] === 168) return 0
  if (o[0] === 10) return 1
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return 2
  return -1
}

export function lanCandidates(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): LanCandidate[] {
  const out: LanCandidate[] = []
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list ?? []) {
      if (i.family !== 'IPv4' || i.internal) continue
      if (privateRank(i.address) < 0) continue // link-local, Tailscale CGNAT, public
      out.push({ name, address: i.address, netmask: i.netmask, cidr: i.cidr ?? `${i.address}/${i.netmask}` })
    }
  }
  return out.sort((a, b) => privateRank(a.address) - privateRank(b.address))
}

/**
 * The address to bind: the configured one if this PC still has it, else
 * (only when nothing is configured) the best private address. A configured
 * address that went away gives null — the servers stay down rather than
 * silently moving to another interface.
 */
export function pickLanAddress(configured: string | undefined, cands: LanCandidate[] = lanCandidates()): LanCandidate | null {
  if (configured) return cands.find((c) => c.address === configured) ?? null
  return cands[0] ?? null
}

export function sameSubnet(ip: string, cand: Pick<LanCandidate, 'address' | 'netmask'>): boolean {
  const a = toInt(ip.replace(/^::ffff:/, ''))
  const b = toInt(cand.address)
  const m = toInt(cand.netmask)
  if (a === null || b === null || m === null) return false
  return (a & m) === (b & m)
}

/** Directed broadcast address of an interface. */
export function broadcastOf(cand: Pick<LanCandidate, 'address' | 'netmask'>): string | null {
  const b = toInt(cand.address)
  const m = toInt(cand.netmask)
  if (b === null || m === null) return null
  const v = (b | ~m) >>> 0
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.')
}
