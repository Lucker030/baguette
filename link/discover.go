package main

import (
	"io"
	"log"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/hashicorp/mdns"
)

// mDNS discovery of baguette (docs/link-protocol.md §1). A paired node finds
// its baguette again by the pinned fingerprint in TXT `fp`, so a new IP is
// followed but a different machine on the old IP is not.

type found struct {
	Host     string // IPv4
	Port     int
	Hostname string
	Version  string
	Protocol int
	FP       string
}

func (f found) addr() string { return net.JoinHostPort(f.Host, strconv.Itoa(f.Port)) }

func discover(timeout time.Duration) ([]found, error) {
	entries := make(chan *mdns.ServiceEntry, 32)
	params := mdns.DefaultParams("_baguette._tcp")
	params.Entries = entries
	params.Timeout = timeout
	params.DisableIPv6 = true
	// stdout belongs to the MCP stream in `mcp` mode; keep the library quiet.
	params.Logger = log.New(io.Discard, "", 0)
	done := make(chan error, 1)
	go func() {
		done <- mdns.Query(params)
		close(entries)
	}()
	seen := map[string]bool{}
	var out []found
	for e := range entries {
		if e.AddrV4 == nil || e.Port == 0 {
			continue
		}
		f := found{Host: e.AddrV4.String(), Port: e.Port, Hostname: strings.TrimSuffix(e.Host, ".")}
		for _, kv := range e.InfoFields {
			k, v, ok := strings.Cut(kv, "=")
			if !ok {
				continue
			}
			switch k {
			case "fp":
				f.FP = strings.ToLower(v)
			case "hostname":
				f.Hostname = v
			case "version":
				f.Version = v
			case "protocol_version":
				f.Protocol, _ = strconv.Atoi(v)
			}
		}
		key := f.addr() + "|" + f.FP
		if !seen[key] {
			seen[key] = true
			out = append(out, f)
		}
	}
	return out, <-done
}

// rediscover finds the baguette with this fingerprint, wherever it is now.
func rediscover(fp string) (*found, error) {
	list, err := discover(3 * time.Second)
	for _, f := range list {
		if f.FP == fp {
			return &f, nil
		}
	}
	return nil, err
}
