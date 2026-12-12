package main

// CPace over ristretto255, byte-for-byte the construction of baguette's
// src/main/lan-crypto.ts + link-pairing.ts (docs/link-protocol.md §5.2).
// cpace_test.go pins it against vectors produced by the TypeScript side.

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"errors"

	"github.com/gtank/ristretto255"
)

const protocol = "baguette-lan-v1"

// lv is the length-prefixed concatenation both sides hash: 4-byte big-endian
// length, then the bytes, for every part.
func lv(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		var l [4]byte
		binary.BigEndian.PutUint32(l[:], uint32(len(p)))
		out = append(out, l[:]...)
		out = append(out, p...)
	}
	return out
}

func s(str string) []byte { return []byte(str) }

func hashLV(parts ...[]byte) []byte {
	h := sha256.Sum256(lv(parts...))
	return h[:]
}

// expandMessageXMD is RFC 9380 §5.3.1 with SHA-512 (what noble's
// ristretto255_hasher uses), for lenInBytes <= 255*64.
func expandMessageXMD(msg, dst []byte, lenInBytes int) []byte {
	const bInBytes, rInBytes = 64, 128
	ell := (lenInBytes + bInBytes - 1) / bInBytes
	dstPrime := append(append([]byte{}, dst...), byte(len(dst)))
	zPad := make([]byte, rInBytes)
	libStr := []byte{byte(lenInBytes >> 8), byte(lenInBytes)}
	h := sha512.New()
	h.Write(zPad)
	h.Write(msg)
	h.Write(libStr)
	h.Write([]byte{0})
	h.Write(dstPrime)
	b0 := h.Sum(nil)
	h.Reset()
	h.Write(b0)
	h.Write([]byte{1})
	h.Write(dstPrime)
	bi := h.Sum(nil)
	out := append([]byte{}, bi...)
	for i := 2; i <= ell; i++ {
		x := make([]byte, len(b0))
		for j := range x {
			x[j] = b0[j] ^ bi[j]
		}
		h.Reset()
		h.Write(x)
		h.Write([]byte{byte(i)})
		h.Write(dstPrime)
		bi = h.Sum(nil)
		out = append(out, bi...)
	}
	return out[:lenInBytes]
}

// generator(code, sid) = hash_to_ristretto255(lv(PROTOCOL, "cpace-generator", code, sid), DST=PROTOCOL+"-cpace")
func generator(code string, sid []byte) *ristretto255.Element {
	u := expandMessageXMD(lv(s(protocol), s("cpace-generator"), s(code), sid), s(protocol+"-cpace"), 64)
	e, _ := ristretto255.NewElement().SetUniformBytes(u)
	return e
}

// linkSid binds the request nonce and both certificate fingerprints (hex) as
// this side observed them.
func linkSid(nonce []byte, serverFP, clientFP string) ([]byte, error) {
	sfp, err := hex.DecodeString(serverFP)
	if err != nil || len(sfp) != 32 {
		return nil, errors.New("bad server fingerprint")
	}
	cfp, err := hex.DecodeString(clientFP)
	if err != nil || len(cfp) != 32 {
		return nil, errors.New("bad client fingerprint")
	}
	h := sha256.Sum256(lv(s("baguette-link-v1-sid"), nonce, sfp, cfp))
	return h[:], nil
}

type cpaceState struct {
	scalar *ristretto255.Scalar
	share  []byte
}

func randomScalar() *ristretto255.Scalar {
	var b [64]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	sc, _ := ristretto255.NewScalar().SetUniformBytes(b[:])
	return sc
}

func cpaceStartWith(code string, sid []byte, x *ristretto255.Scalar) cpaceState {
	p := ristretto255.NewElement().ScalarMult(x, generator(code, sid))
	return cpaceState{scalar: x, share: p.Bytes()}
}

func cpaceStart(code string, sid []byte) cpaceState {
	return cpaceStartWith(code, sid, randomScalar())
}

// cpaceFinish returns ISK. The initiator (baguette-link) passes its own share
// first, the responder's (baguette's) second.
func cpaceFinish(st cpaceState, peerShare, sid, initiatorShare, responderShare []byte) ([]byte, error) {
	peer, err := ristretto255.NewElement().SetCanonicalBytes(peerShare)
	if err != nil {
		return nil, errors.New("invalid pairing share")
	}
	k := ristretto255.NewElement().ScalarMult(st.scalar, peer)
	if k.Equal(ristretto255.NewIdentityElement()) == 1 {
		return nil, errors.New("invalid pairing share")
	}
	return hashLV(s(protocol), s("cpace-isk"), sid, k.Bytes(), initiatorShare, responderShare), nil
}

func pairMac(isk []byte, role, transcript string) []byte {
	m := hmac.New(sha256.New, isk)
	m.Write(lv(s(protocol), s("pair-confirm"), s(role), s(transcript)))
	return m.Sum(nil)
}
