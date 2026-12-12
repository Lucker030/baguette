import { describe, expect, it } from 'vitest'
import { X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import { request } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { fingerprintOfDer, fingerprintOfPem, generateSelfSigned, shortFingerprint } from './link-cert'

describe('generateSelfSigned', () => {
  it('produces a certificate Node parses, with the right subject and key', () => {
    const c = generateSelfSigned('baguette-test')
    const x = new X509Certificate(c.certPem)
    expect(x.subject).toBe('CN=baguette-test')
    expect(x.issuer).toBe('CN=baguette-test')
    expect(x.publicKey.asymmetricKeyType).toBe('ec')
    expect(x.verify(x.publicKey)).toBe(true) // self-signature checks out
    expect(new Date(x.validTo).getUTCFullYear()).toBeGreaterThan(new Date().getUTCFullYear() + 10)
    expect(c.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(fingerprintOfPem(c.certPem)).toBe(c.fingerprint)
  })

  it('gives every certificate its own key and fingerprint', () => {
    expect(generateSelfSigned('a').fingerprint).not.toBe(generateSelfSigned('a').fingerprint)
  })

  it('works for a real mutual-TLS 1.3 handshake, and each side sees the other\'s fingerprint', async () => {
    const srv = generateSelfSigned('srv')
    const cli = generateSelfSigned('cli')
    let seenClientFp = ''
    const server = createServer(
      { cert: srv.certPem, key: srv.keyPem, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        seenClientFp = fingerprintOfDer((req.socket as TLSSocket).getPeerCertificate().raw)
        res.end('ok')
      }
    )
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const seenServerFp = await new Promise<string>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/', agent: false, cert: cli.certPem, key: cli.keyPem, rejectUnauthorized: false, minVersion: 'TLSv1.3' },
        (res) => {
          // Read now: after 'end' the socket may already be detached.
          const fp = fingerprintOfDer((res.socket as TLSSocket).getPeerCertificate().raw)
          res.resume()
          res.on('end', () => resolve(fp))
        }
      )
      req.on('error', reject)
      req.end()
    })
    server.close()
    expect(seenServerFp).toBe(srv.fingerprint)
    expect(seenClientFp).toBe(cli.fingerprint)
  })
})

describe('shortFingerprint', () => {
  it('groups the first 16 hex chars', () => {
    expect(shortFingerprint('0123456789abcdef' + 'f'.repeat(48))).toBe('0123:4567:89ab:cdef')
  })
})
