import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Who may see which tab over baguette-link (docs/link-protocol.md §7).
//
// The competition account is shut out HERE, in code, and nothing in settings
// or link.json can turn that off: its quota and data are shared with
// teammates, and a mis-ticked checkbox must not be enough to hand it to a VM.
// It is recognised two independent ways, so either one alone still blocks it:
// - its baguette account id (`account`, labelled 科研 on the user's PCs);
// - the email its CLAUDE_CONFIG_DIR is signed in as, compared by SHA-256 so
//   the address itself is not in this public repo. That catches the same
//   login re-added under a different account id, or as the default account.
// When the email cannot be read the id rule still applies (fails closed for
// that id; other accounts stay governed by the device's own list).

/** Claude account ids that are never exposed. */
export const COMPETITION_ACCOUNT_IDS: ReadonlySet<string> = new Set(['account'])

/** sha256(lowercased email) of Claude logins that are never exposed. */
export const COMPETITION_EMAIL_SHA256: ReadonlySet<string> = new Set([
  '15f688b83c05825b2014ab9f54f5d976f05d8ea683dca1407d61cf5be183f3b9'
])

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
    /** Tests only; production always uses the built-in list. */
    private readonly hashes: ReadonlySet<string> = COMPETITION_EMAIL_SHA256
  ) {}

  /** True when this account is the competition account. Only Claude accounts can be. */
  blocked(a: PolicyAccount): boolean {
    if (a.provider !== 'claude') return false
    if (a.id && COMPETITION_ACCOUNT_IDS.has(a.id)) return true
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
