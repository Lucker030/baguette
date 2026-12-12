package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

// `baguette-link mcp`: Claude Code's stdio MCP server. Every line from stdin
// (one JSON-RPC message) is POSTed to baguette's /mcp; the reply goes to
// stdout as one line. Nothing else may ever be written to stdout.
//
// Tools are defined on baguette's side only, so this stays a dumb pipe:
// pinning, reconnecting (with backoff and mDNS re-discovery when the
// baguette host moved) and turning transport failures into JSON-RPC errors
// Claude Code can show.

var debug = os.Getenv("BAGUETTE_LINK_DEBUG") != ""

func dbg(format string, a ...any) {
	if debug {
		fmt.Fprintf(os.Stderr, "baguette-link: "+format+"\n", a...)
	}
}

type proxy struct {
	mu     sync.Mutex // guards cfg + client (swapped on re-discovery)
	cfg    *Config
	client *linkClient
	out    *bufio.Writer
	outMu  sync.Mutex
	// newClient is replaceable in tests.
	newClient func(cfg *Config) *linkClient
	find      func(fp string) (*found, error)
	sleep     func(time.Duration)
}

func cmdMcp(args []string) error {
	fs := flag.NewFlagSet("mcp", flag.ExitOnError)
	as := fs.String("as", "", "which paired baguette (needed when there are several)")
	_ = fs.Parse(args)
	if err := useProfile(*as); err != nil {
		return err
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	token, err := loadToken()
	if err != nil {
		return err
	}
	cert, err := loadClientCert()
	if err != nil {
		return err
	}
	p := &proxy{
		cfg: cfg,
		out: bufio.NewWriter(os.Stdout),
		newClient: func(c *Config) *linkClient {
			return newLinkClient(c.Host, c.Port, &cert, c.ServerFP, token, 60*time.Second)
		},
		find:  rediscover,
		sleep: time.Sleep,
	}
	p.client = p.newClient(cfg)
	return p.serve(os.Stdin)
}

func (p *proxy) serve(in io.Reader) error {
	r := bufio.NewReaderSize(in, 1<<20)
	sem := make(chan struct{}, 4) // a few calls in flight; tools all return fast
	var wg sync.WaitGroup
	for {
		line, err := r.ReadString('\n')
		if s := strings.TrimSpace(line); s != "" {
			sem <- struct{}{}
			wg.Add(1)
			go func(msg string) {
				defer func() { <-sem; wg.Done() }()
				p.handle(msg)
			}(s)
		}
		if err != nil {
			wg.Wait()
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

func (p *proxy) write(b []byte) {
	p.outMu.Lock()
	defer p.outMu.Unlock()
	p.out.Write(b)
	p.out.WriteByte('\n')
	p.out.Flush()
}

func (p *proxy) rpcError(id json.RawMessage, code int, msg string) {
	if id == nil {
		return // a notification gets no reply, not even an error
	}
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": msg}})
	p.write(b)
}

func (p *proxy) handle(msg string) {
	var head struct {
		ID json.RawMessage `json:"id"`
	}
	if err := json.Unmarshal([]byte(msg), &head); err != nil {
		p.rpcError(json.RawMessage("null"), -32700, "parse error")
		return
	}
	st, body, err := p.post([]byte(msg))
	if err != nil {
		p.rpcError(head.ID, -32002, fmt.Sprintf("cannot reach baguette: %v", err))
		return
	}
	switch {
	case st == 200:
		p.write([]byte(strings.TrimSpace(string(body))))
	case st == 202:
		// notification accepted
	case st == 401:
		p.rpcError(head.ID, -32001, "baguette refused this device (pairing revoked or invalid). Run `baguette-link pair` again.")
	case st == 426:
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		p.rpcError(head.ID, -32003, protocolAdvice(m))
	default:
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		p.rpcError(head.ID, -32603, fmt.Sprintf("baguette answered HTTP %d: %v", st, m["error"]))
	}
}

// post sends with retries: transport errors back off (0.5 s → 8 s, about 15 s
// in all) and, from the second failure on, look for the baguette with our
// pinned fingerprint on the LAN in case its address changed.
func (p *proxy) post(body []byte) (int, []byte, error) {
	delay := 500 * time.Millisecond
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		p.mu.Lock()
		c := p.client
		p.mu.Unlock()
		st, b, err := c.do("POST", "/mcp", body)
		if err == nil {
			return st, b, nil
		}
		lastErr = err
		dbg("attempt %d: %v", attempt+1, err)
		if errors.Is(err, errPinMismatch) || strings.Contains(err.Error(), errPinMismatch.Error()) {
			// Whatever answers there is not our baguette. Retrying the same
			// address can't change that: look for ours once, else give up now.
			if !p.relocate() {
				return 0, nil, lastErr
			}
			continue
		} else if attempt >= 1 {
			p.relocate()
		}
		if attempt < 5 {
			p.sleep(delay)
			if delay < 8*time.Second {
				delay *= 2
			}
		}
	}
	return 0, nil, lastErr
}

// relocate reports whether it switched to a new address.
func (p *proxy) relocate() bool {
	p.mu.Lock()
	fp := p.cfg.ServerFP
	p.mu.Unlock()
	f, err := p.find(fp)
	if err != nil || f == nil {
		dbg("re-discovery: not found (%v)", err)
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if f.Host == p.cfg.Host && f.Port == p.cfg.Port {
		return false
	}
	dbg("baguette moved: %s:%d → %s", p.cfg.Host, p.cfg.Port, f.addr())
	p.cfg.Host, p.cfg.Port = f.Host, f.Port
	_ = saveConfig(p.cfg)
	p.client = p.newClient(p.cfg)
	return true
}
