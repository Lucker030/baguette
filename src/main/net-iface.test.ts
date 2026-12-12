import { describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { broadcastOf, lanCandidates, pickLanAddress, privateRank, sameSubnet } from './net-iface'

const v4 = (address: string, netmask = '255.255.255.0', internal = false): NetworkInterfaceInfo =>
  ({ address, netmask, family: 'IPv4', mac: '', internal, cidr: null }) as NetworkInterfaceInfo

// The main PC's real interface list (12/2026).
const MAIN_PC = {
  'Ethernet 4': [v4('169.254.53.107', '255.255.0.0'), v4('10.0.0.3')],
  'Ethernet 2': [v4('10.0.0.2')],
  'vEthernet (Default Switch)': [v4('172.28.0.1', '255.255.240.0')],
  Ethernet: [v4('192.168.0.121')],
  Tailscale: [v4('100.91.109.107', '255.255.255.255')],
  'Loopback Pseudo-Interface 1': [v4('127.0.0.1', '255.0.0.0', true)]
}

describe('net-iface', () => {
  it('ranks private ranges and rejects the rest', () => {
    expect(privateRank('192.168.0.5')).toBe(0)
    expect(privateRank('10.1.2.3')).toBe(1)
    expect(privateRank('172.20.0.1')).toBe(2)
    expect(privateRank('172.32.0.1')).toBe(-1)
    expect(privateRank('100.91.109.107')).toBe(-1) // Tailscale
    expect(privateRank('169.254.1.1')).toBe(-1)
    expect(privateRank('8.8.8.8')).toBe(-1)
  })

  it('auto-picks the home LAN on the main PC, never Tailscale', () => {
    const c = lanCandidates(MAIN_PC)
    expect(c.map((x) => x.address)).not.toContain('100.91.109.107')
    expect(pickLanAddress(undefined, c)?.address).toBe('192.168.0.121')
  })

  it('a configured address wins; a configured address that vanished gives null', () => {
    const c = lanCandidates(MAIN_PC)
    expect(pickLanAddress('10.0.0.2', c)?.address).toBe('10.0.0.2')
    expect(pickLanAddress('192.168.0.99', c)).toBeNull()
  })

  it('sameSubnet and broadcastOf', () => {
    const lan = { address: '192.168.0.121', netmask: '255.255.255.0' }
    expect(sameSubnet('192.168.0.241', lan)).toBe(true)
    expect(sameSubnet('::ffff:192.168.0.241', lan)).toBe(true)
    expect(sameSubnet('100.91.109.1', lan)).toBe(false)
    expect(broadcastOf(lan)).toBe('192.168.0.255')
  })
})
