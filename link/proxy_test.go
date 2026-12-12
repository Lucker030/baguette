package main

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A fake baguette over real TLS: /mcp answers per the test.
func fakeBaguette(t *testing.T, h http.HandlerFunc) (*httptest.Server, string, int) {
	t.Helper()
	srv := httptest.NewUnstartedServer(h)
	srv.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequestClientCert}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	host, p, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(p)
	return srv, host, port
}

func testProxy(t *testing.T, cfg *Config, find func(string) (*found, error)) (*proxy, *bytes.Buffer) {
	t.Helper()
	certPEM, keyPEM, _, err := newClientCert("test")
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := tls.X509KeyPair(certPEM, keyPEM)
	var out bytes.Buffer
	t.Setenv("BAGUETTE_LINK_HOME", t.TempDir()) // relocate() saves config
	p := &proxy{
		cfg: cfg,
		out: bufio.NewWriter(&out),
		newClient: func(c *Config) *linkClient {
			return newLinkClient(c.Host, c.Port, &cert, c.ServerFP, "bgl_tok", 5*time.Second)
		},
		find:  find,
		sleep: func(time.Duration) {},
	}
	p.client = p.newClient(cfg)
	return p, &out
}

func lines(b *bytes.Buffer) []map[string]any {
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(b.String()), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		_ = json.Unmarshal([]byte(l), &m)
		out = append(out, m)
	}
	return out
}

func TestProxyPassesRepliesThroughAndSendsHeaders(t *testing.T) {
	srv, host, port := fakeBaguette(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer bgl_tok" || r.Header.Get("X-Baguette-Link-Protocol") != "1" {
			w.WriteHeader(401)
			return
		}
		if len(r.TLS.PeerCertificates) == 0 {
			w.WriteHeader(400)
			return
		}
		b, _ := io.ReadAll(r.Body)
		if bytes.Contains(b, []byte(`"notifications/`)) {
			w.WriteHeader(202)
			return
		}
		w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	})
	fp := fingerprint(srv.Certificate().Raw)
	p, out := testProxy(t, &Config{Host: host, Port: port, ServerFP: fp}, func(string) (*found, error) { return nil, nil })
	_ = p.serve(strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n" + `{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n"))
	got := lines(out)
	if len(got) != 1 || got[0]["result"] == nil {
		t.Fatalf("got %v", out.String())
	}
}

func TestProxyTurns401IntoAReadableError(t *testing.T) {
	srv, host, port := fakeBaguette(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) })
	p, out := testProxy(t, &Config{Host: host, Port: port, ServerFP: fingerprint(srv.Certificate().Raw)}, nil)
	_ = p.serve(strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/list"}` + "\n"))
	got := lines(out)
	e, _ := got[0]["error"].(map[string]any)
	if got[0]["id"].(float64) != 7 || e["code"].(float64) != -32001 || !strings.Contains(e["message"].(string), "pair") {
		t.Fatalf("got %v", out.String())
	}
}

func TestProxyRefusesADifferentServerCertificate(t *testing.T) {
	_, host, port := fakeBaguette(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{}}`))
	})
	p, out := testProxy(t, &Config{Host: host, Port: port, ServerFP: strings.Repeat("ab", 32)}, func(string) (*found, error) { return nil, nil })
	_ = p.serve(strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n"))
	e, _ := lines(out)[0]["error"].(map[string]any)
	if e == nil || e["code"].(float64) != -32002 {
		t.Fatalf("a server with another certificate must not be used: %v", out.String())
	}
}

func TestProxyFindsBaguetteAtANewAddress(t *testing.T) {
	srv, host, port := fakeBaguette(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"moved":true}}`))
	})
	fp := fingerprint(srv.Certificate().Raw)
	// The old address: nothing listens there any more.
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	deadPort := l.Addr().(*net.TCPAddr).Port
	l.Close()
	asked := ""
	p, out := testProxy(t, &Config{Host: "127.0.0.1", Port: deadPort, ServerFP: fp}, func(want string) (*found, error) {
		asked = want
		return &found{Host: host, Port: port, FP: fp}, nil
	})
	_ = p.serve(strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n"))
	if asked != fp {
		t.Fatalf("re-discovery must look for the pinned fingerprint, asked %q", asked)
	}
	if r, _ := lines(out)[0]["result"].(map[string]any); r == nil || r["moved"] != true {
		t.Fatalf("got %v", out.String())
	}
	if p.cfg.Port != port {
		t.Fatal("new address not remembered")
	}
}

func TestParseSums(t *testing.T) {
	m := parseSums([]byte(strings.Repeat("a", 64) + "  baguette-link-linux-amd64\n" + strings.Repeat("b", 64) + " *baguette-link-windows-amd64.exe\nbogus\n"))
	if m["baguette-link-linux-amd64"] != strings.Repeat("a", 64) || m["baguette-link-windows-amd64.exe"] != strings.Repeat("b", 64) || len(m) != 2 {
		t.Fatalf("%v", m)
	}
}

func TestConfigRoundTripAndPrivateFiles(t *testing.T) {
	t.Setenv("BAGUETTE_LINK_HOME", t.TempDir())
	if _, err := loadConfig(); err != errNotPaired {
		t.Fatalf("want errNotPaired, got %v", err)
	}
	c := &Config{Host: "192.168.0.121", Port: 47620, ServerFP: strings.Repeat("c", 64), DeviceName: "vm"}
	if err := saveConfig(c); err != nil {
		t.Fatal(err)
	}
	got, err := loadConfig()
	if err != nil || got.Host != c.Host || got.McpName != "baguette" {
		t.Fatalf("%v %v", got, err)
	}
	if err := removeConfig(); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(); err != errNotPaired {
		t.Fatal("config should be gone")
	}
}
