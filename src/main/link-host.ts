import { join } from 'node:path'
import os from 'node:os'
import type { AppSettings, LinkAccountOption, LinkPairRequest, LinkState } from '../shared/types'
import type { AgentBridge } from './agent-bridge'
import { LinkAudit } from './link-audit'
import { generateSelfSigned, shortFingerprint } from './link-cert'
import { LinkMdns } from './link-mdns'
import { LinkMcp, type LinkTabInfo } from './link-mcp'
import { CompetitionGuard, LINK_KINDS, accountKey } from './link-policy'
import { LINK_PORT, LinkServer, PROTOCOL_VERSION } from './link-server'
import { LinkStore, type Sealer } from './link-store'
import { LinkTaskQueue, TaskError } from './link-tasks'
import { lanCandidates, pickLanAddress } from './net-iface'

// Assembles baguette-link for the app: store, policy, queue, MCP, HTTPS
// server and mDNS, started and stopped to match settings.linkEnabled /
// settings.lanInterface. index.ts only forwards IPC and events here.

export interface LinkHostDeps {
  userData: string
  version: string
  settings(): AppSettings
  bridge(): AgentBridge | null
  sealer: Sealer
  log: { info(m: string): void; warn(m: string): void; error(m: string): void }
  /** State changed: push to the renderer. */
  changed(state: LinkState): void
  /** A device asks to pair: notify the user. */
  pairRequest(r: LinkPairRequest): void
}

const IFACE_CHECK_MS = 30_000

export class LinkHost {
  private readonly store: LinkStore
  private readonly guard = new CompetitionGuard()
  private readonly queue: LinkTaskQueue
  private readonly server: LinkServer
  private readonly mdns: LinkMdns
  private readonly audit: LinkAudit
  private bound: string | null = null
  private ifaceTimer: NodeJS.Timeout | null = null
  private syncing: Promise<void> = Promise.resolve()

  constructor(private readonly deps: LinkHostDeps) {
    this.store = new LinkStore(join(deps.userData, 'link.json'), deps.sealer, deps.log)
    const identity = this.store.serverIdentity(() => generateSelfSigned(`baguette-${os.hostname()}`))
    this.audit = new LinkAudit(join(deps.userData, 'logs', 'link-audit.log'))
    const mcpCtxOf = (deviceId: string): { device: { id: string; name: string; allowed: string[] }; ip: string } | null => {
      const d = this.store.get(deviceId)
      return d ? { device: { id: d.id, name: d.name, allowed: d.allowed }, ip: d.lastIp } : null
    }
    this.queue = new LinkTaskQueue(
      {
        quietFor: (tab) => {
          const t = this.deps.bridge()?.linkTabs().find((x) => x.id === tab)
          return t && t.lastOutput ? Date.now() - t.lastOutput : Infinity
        },
        check: (tab, deviceId) => {
          const ctx = mcpCtxOf(deviceId)
          return ctx ? this.mcp.check(tab, ctx) : 'not_found'
        },
        run: async (tab, prompt) => {
          const b = this.bridgeOrThrow()
          // Never type into a dialog: Enter would answer it (agent-bridge.ts waitingOnChoice).
          if (await b.waitingOnChoice(tab)) {
            throw new TaskError('tab_waiting', 'the tab is waiting on a choice (folder trust / permission / y-n); answer it in baguette, then send again')
          }
          const r = await b.runPrompt(tab, prompt)
          if (b.tabExited(tab)) throw new TaskError('tab_exited', 'the tab’s CLI exited while working on this', r.result)
          return r
        }
      },
      {
        onChange: (t) => {
          if (t.status === 'done' || t.status === 'error') {
            const d = this.store.get(t.deviceId)
            this.audit.write({
              event: 'task_done',
              device: { id: t.deviceId, name: d?.name },
              tab: t.tab,
              task_id: t.id,
              status: t.status,
              ...(t.error ? { error: t.error.code } : {})
            })
          }
        }
      }
    )
    this.mcp = new LinkMcp({
      source: { tabs: () => this.tabs(), tail: (id, n) => this.bridgeOrThrow().tailLines(id, n) },
      guard: this.guard,
      queue: this.queue,
      version: deps.version,
      hostname: os.hostname(),
      audit: (e) => this.audit.write(e)
    })
    this.server = new LinkServer({
      store: this.store,
      identity,
      mcp: this.mcp,
      queue: this.queue,
      version: deps.version,
      hostname: os.hostname(),
      audit: (e) => this.audit.write(e),
      log: deps.log
    })
    this.mdns = new LinkMdns(deps.log)
    this.server.on('changed', () => this.emitState())
    this.server.on('pair-request', (r: LinkPairRequest) => deps.pairRequest(r))
  }

  private readonly mcp: LinkMcp

  /** Start, stop or rebind to match settings. Serialized: toggles can arrive quickly. */
  sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.doSync()).catch((e: Error) => this.deps.log.error(`link: ${e.message}`))
    return this.syncing
  }

  private async doSync(): Promise<void> {
    const s = this.deps.settings()
    if (!s.linkEnabled) {
      this.stopTimer()
      this.mdns.stop()
      await this.server.stop()
      this.bound = null
      return
    }
    const iface = pickLanAddress(s.lanInterface || undefined)
    if (!iface) {
      this.mdns.stop()
      await this.server.stop()
      this.bound = null
      this.server.setError(s.lanInterface ? `這台電腦目前沒有 ${s.lanInterface} 這個位址` : '找不到內網介面（192.168/10/172.16 開頭的位址）')
      this.startTimer()
      return
    }
    if (this.bound === iface.address && this.server.status().running) return
    try {
      const port = await this.server.start(iface, LINK_PORT)
      this.bound = iface.address
      this.mdns.start({
        iface,
        port,
        hostname: os.hostname(),
        version: this.deps.version,
        protocolVersion: PROTOCOL_VERSION,
        fingerprint: this.server.status().fingerprint
      })
    } catch (e) {
      this.bound = null
      this.server.setError(`無法開啟 ${iface.address}:${LINK_PORT}：${(e as Error).message}`)
    }
    this.startTimer()
  }

  /** Re-check the interface now and then: DHCP or an unplugged cable can move it. */
  private startTimer(): void {
    if (this.ifaceTimer) return
    this.ifaceTimer = setInterval(() => {
      const want = pickLanAddress(this.deps.settings().lanInterface || undefined)?.address ?? null
      if (want !== this.bound) void this.sync()
    }, IFACE_CHECK_MS)
    this.ifaceTimer.unref?.()
  }

  private stopTimer(): void {
    if (this.ifaceTimer) clearInterval(this.ifaceTimer)
    this.ifaceTimer = null
  }

  async stop(): Promise<void> {
    this.stopTimer()
    this.mdns.stop()
    await this.server.stop()
  }

  state(): LinkState {
    const s = this.deps.settings()
    return {
      enabled: s.linkEnabled,
      status: this.server.status(),
      interfaces: lanCandidates(),
      configured: s.lanInterface,
      requests: this.server.pairing.list(),
      devices: this.store.list().map((d) => ({
        id: d.id,
        name: d.name,
        fingerprint: shortFingerprint(d.clientFp),
        pairedAt: d.pairedAt,
        lastSeen: d.lastSeen,
        lastIp: d.lastIp,
        allowed: d.allowed
      })),
      accounts: this.accountOptions()
    }
  }

  approve(id: string): void {
    this.server.pairing.approve(id)
  }

  deny(id: string): void {
    this.server.pairing.deny(id)
  }

  revoke(id: string): boolean {
    return this.server.revoke(id)
  }

  /** Only real account keys, and never a locked one, are stored. */
  setAllowed(id: string, keys: unknown): LinkState {
    const valid = new Map(this.accountOptions().map((a) => [a.key, a]))
    const list = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string' && !!valid.get(k) && !valid.get(k)!.locked) : []
    if (!this.store.setAllowed(id, list)) throw new Error('找不到這個裝置')
    this.audit.write({ event: 'permissions', device: { id }, allowed: list })
    this.emitState()
    return this.state()
  }

  private emitState(): void {
    try {
      this.deps.changed(this.state())
    } catch (e) {
      this.deps.log.warn(`link: state push failed: ${(e as Error).message}`)
    }
  }

  private bridgeOrThrow(): AgentBridge {
    const b = this.deps.bridge()
    if (!b) throw new Error('agent bridge unavailable')
    return b
  }

  /** The accounts a device can be given: each CLI's default + every account in settings. */
  private accountOptions(): LinkAccountOption[] {
    const out: LinkAccountOption[] = []
    const accounts = this.deps.settings().accounts
    for (const provider of LINK_KINDS) {
      out.push({ key: accountKey(provider, null), provider, label: 'default', locked: this.guard.blocked({ provider, id: null }) })
      for (const a of accounts) {
        if ((a.provider ?? 'claude') !== provider) continue
        out.push({
          key: accountKey(provider, a.id),
          provider,
          label: a.label,
          locked: this.guard.blocked({ provider, id: a.id, configDir: a.configDir })
        })
      }
    }
    return out
  }

  private tabs(): LinkTabInfo[] {
    const b = this.deps.bridge()
    if (!b) return []
    const accounts = this.deps.settings().accounts
    const now = Date.now()
    return b.linkTabs().map((t) => {
      const acct = t.accountId ? accounts.find((a) => a.id === t.accountId && (a.provider ?? 'claude') === t.provider) : undefined
      return {
        id: t.id,
        name: t.name,
        provider: t.provider,
        accountId: t.accountId,
        accountLabel: acct?.label ?? (t.accountId ? t.accountId : 'default'),
        configDir: acct?.configDir,
        exited: t.exited,
        active: t.lastOutput > 0 && now - t.lastOutput < 3000
      }
    })
  }
}
