import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Who may see which tab over baguette-link (docs/link-protocol.md §7).
//
// Hard exclusion of an account, in code, independent of settings: an account
// on these lists is shown locked in the GUI and never reachable over the link,
// whatever a device's list says. It is recognised two independent ways:
// - its baguette account id;
// - the email its CLAUDE_CONFIG_DIR is signed in as, compared by SHA-256 so
//   the address itself is not in this public repo (catches the same login
//   re-added under another id, or as the default account).
//
// Both lists are EMPTY since 2026-12-12: the user wants the 科研 account (id
// `account`) reachable like any other, i.e. only when ticked for a device.
// To shut an account out again, add its id or email hash here.

/** Claude account ids that are never exposed. */
export const COMPETITION_ACCOUNT_IDS: ReadonlySet<string> = new Set<string>()

/** sha256(lowercased email) of Claude logins that are never exposed. */
export const COMPETITION_EMAIL_SHA256: ReadonlySet<string> = new Set<string>()

/** CLIs a link device can ever reach; shell tabs would be a remote shell. */
export const LINK_KINDS = ['claude', 'codex', 'copilot', 'antigravity'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

export function isLinkKind(v: unknown): v is LinkKind {
  return typeof v === 'string' && (LINK_KINDS as readonly string[]).includes(v)
}

/** `<provider>:<accountId>`, `default` for a CLI's own default account. */
export function accountKey(provider: string, accountId: string | undefined | null): string {
  return `${provider}:${accountId || 'default'}`
}

export function emailHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
}

/** The email Claude Code is signed in as for a config dir (undefined = the default ~/.claude). */
export function claudeEmail(configDir: string | undefined, home = homedir()): string | undefined {
  // With CLAUDE_CONFIG_DIR the state file is <dir>/.claude.json; without it,
  // ~/.claude.json (next to ~/.claude, not inside it).
  const file = configDir ? join(configDir, '.claude.json') : join(home, '.claude.json')
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { oauthAccount?: { emailAddress?: unknown } }
    const e = j.oauthAccount?.emailAddress
    return typeof e === 'string' && e.includes('@') ? e : undefined
  } catch {
    return undefined
  }
}

export interface PolicyAccount {
  provider: string
  /** undefined/null = that CLI's default account. */
  id: string | null | undefined
  configDir?: string
}

export class CompetitionGuard {
  private cache = new Map<string, { at: number; blocked: boolean }>()

  constructor(
    private readonly readEmail: (configDir: string | undefined) => string | undefined = (d) => claudeEmail(d),
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
    /** Tests only; production always uses the built-in lists. */
    private readonly hashes: ReadonlySet<string> = COMPETITION_EMAIL_SHA256,
    private readonly ids: ReadonlySet<string> = COMPETITION_ACCOUNT_IDS
  ) {}

  /** True when this account is on the exclusion lists. Only Claude accounts can be. */
  blocked(a: PolicyAccount): boolean {
    if (a.provider !== 'claude') return false
    if (a.id && this.ids.has(a.id)) return true
    if (this.hashes.size === 0) return false
    const key = a.configDir ?? '<default>'
    const hit = this.cache.get(key)
    if (hit && this.now() - hit.at < this.ttlMs) return hit.blocked
    const email = this.readEmail(a.configDir)
    const blocked = !!email && this.hashes.has(emailHash(email))
    this.cache.set(key, { at: this.now(), blocked })
    return blocked
  }
}

/** Whether a device with `allowed` may use a tab of this kind + account. */
export function mayUse(
  guard: CompetitionGuard,
  allowed: readonly string[],
  tab: { provider: string; accountId?: string | null; configDir?: string }
): boolean {
  if (!isLinkKind(tab.provider)) return false
  if (guard.blocked({ provider: tab.provider, id: tab.accountId, configDir: tab.configDir })) return false
  return allowed.includes(accountKey(tab.provider, tab.accountId))
}
