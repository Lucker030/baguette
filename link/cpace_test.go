package main

import (
	"bytes"
	"encoding/hex"
	"math/big"
	"testing"

	"github.com/gtank/ristretto255"
)

// Produced by the TypeScript side (noble ristretto255 + lan-crypto's
// construction) with nonce=0x07*16, server fp aa…, client fp bb…, code
// 123456, scalars x=12345678901234567890, y=98765432109876543210,
// transcript "req-1". If these drift, pairing between baguette and
// baguette-link silently stops working.
const (
	vecSid = "ff774bb4961651bdea611eeab22e7dbd176b666c1f27dddb1581f2a91e6e8873"
	vecGen = "9c53de49e626420a2d1d5e4b05637b3c95ba4b50b401b59e63e785d4bf637a14"
	vecX   = "7202cb22c24dd892a9c25c4c292f6642137447a49056ea13ffb2214e24560c26"
	vecY   = "f2d7a0c58b790c7c12a18a6fea60f86dafed73c94b5a42649eb277a6a7ce211b"
	vecIsk = "e1296838a8d5c92a719dd45e9e5a5d5a4468a4b41b6d019a03e70d9e6850a85f"
	vecMac = "37c0b1c1283845ab6f5e85f1ffd0096a72b31471657f0c5ad84bede4d13bf3d3"
)

func scalarOf(t *testing.T, dec string) *ristretto255.Scalar {
	n, _ := new(big.Int).SetString(dec, 10)
	be := n.FillBytes(make([]byte, 32))
	le := make([]byte, 32)
	for i := range be {
		le[i] = be[31-i]
	}
	sc, err := ristretto255.NewScalar().SetCanonicalBytes(le)
	if err != nil {
		t.Fatal(err)
	}
	return sc
}

func TestCPaceMatchesTypeScript(t *testing.T) {
	sid, err := linkSid(bytes.Repeat([]byte{7}, 16), stringsRepeat("aa", 32), stringsRepeat("bb", 32))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(sid) != vecSid {
		t.Fatalf("sid %x", sid)
	}
	if got := hex.EncodeToString(generator("123456", sid).Bytes()); got != vecGen {
		t.Fatalf("generator %s", got)
	}
	a := cpaceStartWith("123456", sid, scalarOf(t, "12345678901234567890"))
	b := cpaceStartWith("123456", sid, scalarOf(t, "98765432109876543210"))
	if hex.EncodeToString(a.share) != vecX || hex.EncodeToString(b.share) != vecY {
		t.Fatalf("shares %x %x", a.share, b.share)
	}
	isk, err := cpaceFinish(a, b.share, sid, a.share, b.share)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(isk) != vecIsk {
		t.Fatalf("isk %x", isk)
	}
	if got := hex.EncodeToString(pairMac(isk, "initiator", "req-1")); got != vecMac {
		t.Fatalf("mac %s", got)
	}
	// And the other side agrees.
	isk2, _ := cpaceFinish(b, a.share, sid, a.share, b.share)
	if !bytes.Equal(isk, isk2) {
		t.Fatal("sides disagree")
	}
}

func TestCPaceWrongCodeDisagrees(t *testing.T) {
	sid, _ := linkSid(make([]byte, 16), stringsRepeat("aa", 32), stringsRepeat("bb", 32))
	a := cpaceStart("111111", sid)
	b := cpaceStart("222222", sid)
	i1, _ := cpaceFinish(a, b.share, sid, a.share, b.share)
	i2, _ := cpaceFinish(b, a.share, sid, a.share, b.share)
	if bytes.Equal(i1, i2) {
		t.Fatal("different codes must give different keys")
	}
}

func TestCPaceRejectsIdentity(t *testing.T) {
	sid, _ := linkSid(make([]byte, 16), stringsRepeat("aa", 32), stringsRepeat("bb", 32))
	a := cpaceStart("111111", sid)
	if _, err := cpaceFinish(a, make([]byte, 32), sid, a.share, make([]byte, 32)); err == nil {
		t.Fatal("identity share must be rejected")
	}
}

func stringsRepeat(x string, n int) string {
	return string(bytes.Repeat([]byte(x), n))
}
