import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGY_CRED_TARGET, switchAgyAccount, type CredBackend, type WindowsCredBlob } from './agy-accounts'

describe('switchAgyAccount', () => {
  const dirs: string[] = []
  const makeDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'baguette-agy-acct-'))
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('snapshots outgoing account, clears OS slot for new account, and restores when switching back', async () => {
    let active: WindowsCredBlob | null = { userName: 'alice@example.com', blobBase64: 'YWxpY2U=', persist: 2 }
    const backend: CredBackend = {
      read: async (t) => (t === AGY_CRED_TARGET ? active : null),
      write: async (t, c) => {
        if (t === AGY_CRED_TARGET) active = c
      },
      remove: async (t) => {
        if (t === AGY_CRED_TARGET) active = null
      }
    }
    const deps = {
      slotsRoot: makeDir(),
      backend,
      encrypt: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decrypt: (cipher: Buffer) => cipher.toString('utf8').replace(/^enc:/, '')
    }

    // Switch default -> work (no snapshot yet): backs up alice, clears OS slot
    const r1 = await switchAgyAccount(null, 'work', deps)
    expect(r1.restored).toBe(false)
    expect(active).toBeNull()

    // User signs into bob while on work
    active = { userName: 'bob@example.com', blobBase64: 'Ym9i', persist: 2 }

    // Switch work -> default: backs up bob, restores alice
    const r2 = await switchAgyAccount('work', null, deps)
    expect(r2.restored).toBe(true)
    expect(active?.userName).toBe('alice@example.com')

    // Switch default -> work: restores bob
    const r3 = await switchAgyAccount('default', 'work', deps)
    expect(r3.restored).toBe(true)
    expect(active?.userName).toBe('bob@example.com')
  })

  it('rejects invalid slot ids', async () => {
    const deps = {
      slotsRoot: makeDir(),
      backend: { read: async () => null, write: async () => {}, remove: async () => {} },
      encrypt: (p: string) => Buffer.from(p),
      decrypt: (c: Buffer) => c.toString('utf8')
    }
    await expect(switchAgyAccount('default', '../escape', deps)).rejects.toThrow(/無效/)
  })
})
