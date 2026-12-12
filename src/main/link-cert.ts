import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'

// A self-signed ECDSA P-256 certificate for the link server
// (docs/link-protocol.md §2). Node can parse X.509 but not create it, and a
// whole PKI library for one fixed certificate shape is a lot of surface, so
// the DER is assembled here by hand: version 3, random serial,
// ecdsa-with-SHA256, CN=<name> as both issuer and subject, no extensions.
// Nobody validates a chain — both sides pin the certificate's fingerprint —
// so the certificate only has to be well-formed enough for TLS stacks (Node,
// Go) to accept it. Tested by parsing the result with X509Certificate and
// completing a real TLS handshake with it.

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), len(body.length), body])
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts))

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number)
  const out = [40 * parts[0] + parts[1]]
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f]
    for (let v = p >> 7; v > 0; v >>= 7) stack.unshift((v & 0x7f) | 0x80)
    out.push(...stack)
  }
  return tlv(0x06, Buffer.from(out))
}

function integer(bytes: Buffer): Buffer {
  let b = bytes
  while (b.length > 1 && b[0] === 0 && b[1] < 0x80) b = b.subarray(1)
  if (b[0] >= 0x80) b = Buffer.concat([Buffer.from([0]), b])
  return tlv(0x02, b)
}

/** GeneralizedTime (valid for every year, unlike UTCTime's 1950–2049). */
function time(d: Date): Buffer {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  const s = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return tlv(0x18, Buffer.from(s, 'ascii'))
}

function name(cn: string): Buffer {
  return seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))))
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'))

export interface SelfSigned {
  certPem: string
  keyPem: string
  /** SHA-256 of the certificate DER, lowercase hex. */
  fingerprint: string
}

export function generateSelfSigned(commonName: string, years = 20, now = new Date()): SelfSigned {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const serial = randomBytes(16)
  serial[0] &= 0x7f // positive
  const notBefore = new Date(now.getTime() - 24 * 3600_000) // tolerate a slow clock on the other side
  const notAfter = new Date(now.getTime())
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + years)
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))), // [0] version v3
    integer(serial),
    ECDSA_SHA256,
    name(commonName),
    seq(time(notBefore), time(notAfter)),
    name(commonName),
    spki
  )
  const signature = sign('sha256', tbs, privateKey) // DER-encoded ECDSA signature
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])))
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return { certPem, keyPem, fingerprint: fingerprintOfDer(der) }
}

export function fingerprintOfDer(der: Uint8Array): string {
  return createHash('sha256').update(der).digest('hex')
}

export function fingerprintOfPem(pem: string): string {
  return fingerprintOfDer(new X509Certificate(pem).raw)
}

/** "ab12cd34…" style prefix for showing to a person. */
export function shortFingerprint(fp: string): string {
  return fp.slice(0, 16).replace(/(.{4})(?=.)/g, '$1:')
}
