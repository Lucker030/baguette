package main

import (
	"errors"
	"fmt"
	"time"
)

// status and unpair. Neither ever prints the token.

func cmdStatus(_ []string) error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	fmt.Printf("Paired with:   %s (%s:%d)\n", cfg.ServerName, cfg.Host, cfg.Port)
	fmt.Printf("Server cert:   %s\n", shortFP(cfg.ServerFP))
	fmt.Printf("This device:   %s (%s)\n", cfg.DeviceName, cfg.DeviceID)
	fmt.Printf("Paired at:     %s\n", cfg.PairedAt.Local().Format(time.RFC3339))
	fmt.Printf("MCP name:      %s\n", cfg.McpName)
	fmt.Printf("baguette-link: %s (protocol %d)\n", version, protocolVersion)
	token, err := loadToken()
	if err != nil {
		return err
	}
	cert, err := loadClientCert()
	if err != nil {
		return err
	}
	ping := func(c *Config) (time.Duration, error) {
		cl := newLinkClient(c.Host, c.Port, &cert, c.ServerFP, token, 5*time.Second)
		t0 := time.Now()
		err := cl.doJSON("GET", "/link/v1/ping", nil, nil)
		return time.Since(t0), err
	}
	d, err := ping(cfg)
	if err != nil {
		var he *httpStatusError
		if errors.As(err, &he) && he.Status == 401 {
			fmt.Println("Connection:    REFUSED — this device was revoked in baguette. Run `baguette-link pair` again.")
			return nil
		}
		fmt.Printf("Connection:    failed at %s:%d (%v); looking on the LAN…\n", cfg.Host, cfg.Port, err)
		if f, ferr := rediscover(cfg.ServerFP); ferr == nil && f != nil {
			cfg.Host, cfg.Port = f.Host, f.Port
			_ = saveConfig(cfg)
			if d, err = ping(cfg); err == nil {
				fmt.Printf("Connection:    OK at new address %s, %d ms\n", f.addr(), d.Milliseconds())
				return nil
			}
		}
		fmt.Println("Connection:    not reachable (is baguette running with 節點連線 on?)")
		return nil
	}
	fmt.Printf("Connection:    OK, %d ms\n", d.Milliseconds())
	return nil
}

func cmdUnpair(_ []string) error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	token, terr := loadToken()
	cert, cerr := loadClientCert()
	if terr == nil && cerr == nil {
		cl := newLinkClient(cfg.Host, cfg.Port, &cert, cfg.ServerFP, token, 5*time.Second)
		if err := cl.doJSON("POST", "/link/v1/unpair", map[string]any{}, nil); err != nil {
			fmt.Printf("Could not tell baguette (%v); revoke this device there by hand if it is still listed.\n", err)
		} else {
			fmt.Println("Revoked on baguette.")
		}
	}
	unregisterFromClaude(cfg.McpName)
	if err := removeConfig(); err != nil {
		return err
	}
	fmt.Println("Local pairing removed.")
	return nil
}
