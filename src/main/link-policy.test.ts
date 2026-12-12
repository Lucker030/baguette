import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMPETITION_EMAIL_SHA256, CompetitionGuard, accountKey, claudeEmail, emailHash, mayUse } from './link-policy'

const noEmail = (): undefined => undefined

describe('CompetitionGuard', () => {
  it('blocks the competition account id whatever its email', () => {
    const g = new CompetitionGuard(noEmail)
    expect(g.blocked({ provider: 'claude', id: 'account' })).toBe(true)
  })

  const listed = new Set([emailHash('team@example.com')])
  const guardFor = (email: string | undefined): CompetitionGuard => new CompetitionGuard(() => email, 30_000, Date.now, listed)

  it('blocks a login whose email is on the list, under any account id, case-insensitively', () => {
    expect(guardFor('Team@Example.com ').blocked({ provider: 'claude', id: 'personal', configDir: 'c:/x' })).toBe(true)
    expect(guardFor('other@example.com').blocked({ provider: 'claude', id: 'personal', configDir: 'c:/x' })).toBe(false)
  })

  it('blocks the default account too when its email is listed', () => {
    expect(guardFor('team@example.com').blocked({ provider: 'claude', id: undefined })).toBe(true)
  })

  it('an unreadable email leaves only the id rule', () => {
    expect(guardFor(undefined).blocked({ provider: 'claude', id: 'personal' })).toBe(false)
    expect(guardFor(undefined).blocked({ provider: 'claude', id: 'account' })).toBe(true)
  })

  it('never blocks a non-Claude account', () => {
    const g = new CompetitionGuard(() => {
      throw new Error('must not read an email for codex')
    })
    expect(g.blocked({ provider: 'codex', id: 'account' })).toBe(false)
  })

  it('caches the email lookup for a while', () => {
    let reads = 0
    let now = 0
    const g = new CompetitionGuard(
      () => {
        reads++
        return 'a@b.c'
      },
      1000,
      () => now
    )
    g.blocked({ provider: 'claude', id: 'p', configDir: 'd' })
    g.blocked({ provider: 'claude', id: 'p', configDir: 'd' })
    expect(reads).toBe(1)
    now = 2000
    g.blocked({ provider: 'claude', id: 'p', configDir: 'd' })
    expect(reads).toBe(2)
  })
})

describe('emailHash vs the real list', () => {
  it('the listed hash is a lowercase sha256 of a lowercased email (format check)', () => {
    for (const h of COMPETITION_EMAIL_SHA256) expect(h).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('claudeEmail', () => {
  it('reads oauthAccount.emailAddress from <dir>/.claude.json, or ~/.claude.json for the default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bg-policy-'))
    try {
      writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'me@x.io' } }))
      expect(claudeEmail(dir)).toBe('me@x.io')
      expect(claudeEmail(undefined, dir)).toBe('me@x.io')
      expect(claudeEmail(join(dir, 'missing'))).toBeUndefined()
      writeFileSync(join(dir, '.claude.json'), '{not json')
      expect(claudeEmail(dir)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('mayUse', () => {
  const g = new CompetitionGuard(noEmail)
  it('needs the account on the device list', () => {
    expect(mayUse(g, [], { provider: 'claude', accountId: 'personal' })).toBe(false)
    expect(mayUse(g, ['claude:personal'], { provider: 'claude', accountId: 'personal' })).toBe(true)
    expect(mayUse(g, ['claude:default'], { provider: 'claude' })).toBe(true)
    expect(mayUse(g, ['claude:default'], { provider: 'codex' })).toBe(false)
  })

  it('never allows the competition account, even when listed', () => {
    expect(mayUse(g, ['claude:account'], { provider: 'claude', accountId: 'account' })).toBe(false)
  })

  it('never allows shell tabs', () => {
    expect(mayUse(g, ['shell:default'], { provider: 'shell' })).toBe(false)
  })

  it('accountKey', () => {
    expect(accountKey('codex', null)).toBe('codex:default')
    expect(accountKey('codex', 'bus')).toBe('codex:bus')
  })
})
