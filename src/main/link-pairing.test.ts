import { describe, expect, it } from 'vitest'
import { cpaceFinish, cpaceStart, pairMac } from './lan-crypto'
import { LinkPairing, PAIR_ATTEMPTS, PAIR_CODE_MS, PairError, linkSid } from './link-pairing'

const SERVER_FP = 'a'.repeat(64)
const CLIENT_FP = 'b'.repeat(64)

function setup(now = { t: 1_000_000 }) {
  const grants: string[] = []
  const p = new LinkPairing({
    serverFp: () => SERVER_FP,
    grant: (r) => {
      grants.push(r.deviceName)
      return { deviceId: 'dev-1', token: 'bgl_secret' }
    },
    now: () => now.t
  })
  return { p, grants, now }
}

/** What baguette-link does (§5.3 steps 3–5), with the fingerprints IT observes. */
function client(p: LinkPairing, id: string, nonceB64: string, code: string, seenServerFp = SERVER_FP, clientFp = CLIENT_FP) {
  const sid = linkSid(Buffer.from(nonceB64, 'base64'), seenServerFp, clientFp)
  const mine = cpaceStart(code, sid)
  const r = p.finish(id, Buffer.from(mine.share).toString('base64'), clientFp)
  const theirs = Buffer.from(r.share, 'base64')
  const isk = cpaceFinish(mine, theirs, sid, mine.share, theirs)
  const serverOk = pairMac(isk, 'responder', id).equals(Buffer.from(r.confirm, 'base64'))
  return { serverOk, confirm: () => p.confirm(id, pairMac(isk, 'initiator', id).toString('base64'), clientFp) }
}

const codeOf = (p: LinkPairing, id: string): string => p.list().find((r) => r.id === id)!.code

describe('LinkPairing', () => {
  it('pairs with the right code, but issues nothing until approved; the token is handed out once', async () => {
    const { p, grants } = setup()
    const s = p.start('claude-vm', CLIENT_FP, '192.168.0.241')
    const c = client(p, s.request_id, s.nonce, codeOf(p, s.request_id))
    expect(c.serverOk).toBe(true)
    expect(c.confirm()).toEqual({ status: 'awaiting_approval' })
    expect(p.poll(s.request_id, CLIENT_FP)).toEqual({ status: 'pending' })
    expect(grants).toEqual([])
    p.approve(s.request_id)
    expect(grants).toEqual(['claude-vm'])
    expect(await p.wait(s.request_id, CLIENT_FP, 10)).toEqual({ status: 'approved', device_id: 'dev-1', token: 'bgl_secret' })
    expect(p.poll(s.request_id, CLIENT_FP)).toEqual({ status: 'expired' })
  })

  it('a wrong code fails the server MAC check on the device and the confirm on the server', () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    const right = codeOf(p, s.request_id)
    const wrong = right === '000000' ? '000001' : '000000'
    const c = client(p, s.request_id, s.nonce, wrong)
    expect(c.serverOk).toBe(false)
    expect(() => c.confirm()).toThrow(/wrong pairing code/)
    expect(() => p.approve(s.request_id)).toThrow()
  })

  it('a relay with its own certificate cannot complete pairing even WITH the right code', () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    // The device saw the relay's certificate, not the server's.
    const c = client(p, s.request_id, s.nonce, codeOf(p, s.request_id), 'c'.repeat(64))
    expect(c.serverOk).toBe(false)
    expect(() => c.confirm()).toThrow(PairError)
  })

  it(`locks after ${PAIR_ATTEMPTS} wrong attempts`, () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    const wrong = codeOf(p, s.request_id) === '000000' ? '000001' : '000000'
    for (let i = 0; i < PAIR_ATTEMPTS; i++) {
      try {
        client(p, s.request_id, s.nonce, wrong).confirm()
      } catch {
        /* expected */
      }
    }
    expect(p.list()[0].state).toBe('locked')
    // Even the right code is refused now.
    expect(() => client(p, s.request_id, s.nonce, codeOf(p, s.request_id))).toThrow(/locked/)
  })

  it('the code expires after two minutes', () => {
    const now = { t: 1_000_000 }
    const { p } = setup(now)
    const s = p.start('vm', CLIENT_FP, 'ip')
    now.t += PAIR_CODE_MS + 1
    expect(() => client(p, s.request_id, s.nonce, '123456')).toThrow(/expired/)
    expect(p.poll(s.request_id, CLIENT_FP)).toEqual({ status: 'expired' })
  })

  it('refuses a different client certificate mid-request', () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    expect(() => client(p, s.request_id, s.nonce, codeOf(p, s.request_id), SERVER_FP, 'd'.repeat(64))).toThrow(/certificate/)
  })

  it('denied requests report denied', () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    p.deny(s.request_id)
    expect(p.poll(s.request_id, CLIENT_FP)).toEqual({ status: 'denied' })
  })

  it('needs a name and a certificate, and limits open requests', () => {
    const { p } = setup()
    expect(() => p.start('  ', CLIENT_FP, 'ip')).toThrow(/device_name/)
    expect(() => p.start('x', '', 'ip')).toThrow(/certificate/)
    for (let i = 0; i < 4; i++) p.start(`d${i}`, String(i).repeat(64), 'ip')
    expect(() => p.start('d5', '5'.repeat(64), 'ip')).toThrow(/too many/)
  })

  it('the GUI view never carries a key or token, and hides the code once verified', () => {
    const { p } = setup()
    const s = p.start('vm', CLIENT_FP, 'ip')
    client(p, s.request_id, s.nonce, codeOf(p, s.request_id)).confirm()
    const v = p.list()[0] as unknown as Record<string, unknown>
    expect(v.code).toBe('')
    expect(v.isk).toBeUndefined()
    expect(v.grant).toBeUndefined()
  })
})

describe('LinkPairing re-entrancy', () => {
  it('a change listener that approves whatever is awaiting grants exactly once', () => {
    const grants: string[] = []
    const p: LinkPairing = new LinkPairing({
      serverFp: () => SERVER_FP,
      grant: (r) => {
        grants.push(r.deviceName)
        p.emit('changed') // what the real store + server do
        return { deviceId: 'd', token: 't' }
      }
    })
    p.on('changed', () => {
      for (const r of p.list()) if (r.state === 'awaiting_approval') p.approve(r.id)
    })
    const s = p.start('vm', CLIENT_FP, 'ip')
    client(p, s.request_id, s.nonce, codeOf(p, s.request_id)).confirm()
    expect(grants).toEqual(['vm'])
  })
})
