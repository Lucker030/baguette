package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// The HTTPS client: TLS 1.3, our client certificate, and the server
// certificate checked against the pinned fingerprint (there is no CA). While
// pairing nothing is pinned yet; the fingerprint seen is recorded instead and
// bound into CPace, which is what makes that first connection safe.

const protocolVersion = 1

type linkClient struct {
	http   *http.Client
	base   string
	token  string
	mu     sync.Mutex
	seenFP string
}

// errPinMismatch: the host answering is not the baguette this node paired with.
var errPinMismatch = errors.New("server certificate does not match the paired baguette")

func newLinkClient(host string, port int, cert *tls.Certificate, pin, token string, timeout time.Duration) *linkClient {
	c := &linkClient{base: "https://" + net.JoinHostPort(host, strconv.Itoa(port)), token: token}
	cfg := &tls.Config{
		MinVersion:         tls.VersionTLS13,
		InsecureSkipVerify: true, // replaced by VerifyConnection's pin check
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errors.New("server sent no certificate")
			}
			fp := fingerprint(cs.PeerCertificates[0].Raw)
			c.mu.Lock()
			c.seenFP = fp
			c.mu.Unlock()
			if pin != "" && fp != pin {
				return errPinMismatch
			}
			return nil
		},
	}
	if cert != nil {
		cfg.Certificates = []tls.Certificate{*cert}
	}
	c.http = &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			TLSClientConfig:     cfg,
			DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			TLSHandshakeTimeout: 5 * time.Second,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     50 * time.Second,
			ForceAttemptHTTP2:   false,
		},
	}
	return c
}

func (c *linkClient) observedFP() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seenFP
}

type httpStatusError struct {
	Status int
	Body   map[string]any
}

func (e *httpStatusError) Error() string {
	if m, ok := e.Body["error"].(string); ok {
		return fmt.Sprintf("HTTP %d: %s", e.Status, m)
	}
	return fmt.Sprintf("HTTP %d", e.Status)
}

// do sends one request. raw returns the body bytes as-is (the MCP proxy
// forwards them untouched); JSON callers use doJSON.
func (c *linkClient) do(method, path string, body []byte) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, c.base+path, rd)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("X-Baguette-Link-Protocol", strconv.Itoa(protocolVersion))
	req.Header.Set("User-Agent", "baguette-link/"+version)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	return res.StatusCode, b, err
}

func (c *linkClient) doJSON(method, path string, in any, out any) error {
	var body []byte
	if in != nil {
		body, _ = json.Marshal(in)
	}
	st, b, err := c.do(method, path, body)
	if err != nil {
		return err
	}
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	if st >= 400 {
		return &httpStatusError{Status: st, Body: m}
	}
	if out != nil && len(b) > 0 {
		return json.Unmarshal(b, out)
	}
	return nil
}

// protocolAdvice turns a 426 into which side to update.
func protocolAdvice(body map[string]any) string {
	srv, _ := body["server_protocol"].(float64)
	min, _ := body["min_protocol"].(float64)
	if protocolVersion < int(min) {
		return "this baguette-link is too old for that baguette: run `baguette-link update`"
	}
	if protocolVersion > int(srv) {
		return "that baguette is older than this baguette-link: update baguette (設定 → 檢查更新)"
	}
	return "protocol version mismatch"
}
