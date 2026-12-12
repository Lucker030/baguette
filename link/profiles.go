package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// One node can be paired with several baguettes (the main PC, the idle PC…).
// Each pairing is a profile: <config dir>/hosts/<name>/ with its own pins,
// token and client certificate, registered with Claude Code as its own MCP
// server named <name> — so its tools are mcp__<name>__send etc., and each
// baguette can revoke this node on its own. One process serves one profile
// (`baguette-link mcp --as <name>`), so the proxy stays a dumb pipe.
//
// Before profiles, a pairing lived directly in the config dir; it is moved
// to hosts/<its mcp name> the first time this version runs.

// profile is the pairing this process works on; set once by useProfile.
var profile string

var profileNameRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,40}$`)

func validProfileName(n string) error {
	if !profileNameRE.MatchString(n) {
		return fmt.Errorf("invalid name %q: letters, digits, - and _ only (it becomes the MCP server name)", n)
	}
	return nil
}

func hostsDir() (string, error) {
	d, err := configDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "hosts"), nil
}

// dataDir is the current profile's directory.
func dataDir() (string, error) {
	if profile == "" {
		return "", errors.New("internal: no profile selected")
	}
	h, err := hostsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(h, profile), nil
}

// migrateLegacy moves a pre-profile pairing into hosts/<mcp name>.
func migrateLegacy() error {
	base, err := configDir()
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(base, "config.json")); err != nil {
		return nil
	}
	name := "baguette"
	if b, err := os.ReadFile(filepath.Join(base, "config.json")); err == nil {
		if m := regexp.MustCompile(`"mcp_name"\s*:\s*"([A-Za-z0-9_-]{1,40})"`).FindSubmatch(b); m != nil {
			name = string(m[1])
		}
	}
	dst := filepath.Join(base, "hosts", name)
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return err
	}
	for _, f := range []string{"config.json", "token", "client.crt", "client.key"} {
		if err := os.Rename(filepath.Join(base, f), filepath.Join(dst, f)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// profiles lists paired baguettes by name.
func profiles() ([]string, error) {
	if err := migrateLegacy(); err != nil {
		return nil, err
	}
	h, err := hostsDir()
	if err != nil {
		return nil, err
	}
	ents, err := os.ReadDir(h)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range ents {
		if e.IsDir() && profileNameRE.MatchString(e.Name()) {
			if _, err := os.Stat(filepath.Join(h, e.Name(), "config.json")); err == nil {
				out = append(out, e.Name())
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

// useProfile picks the profile for a command that needs an existing pairing:
// the one named, else the only one there is.
func useProfile(name string) error {
	list, err := profiles()
	if err != nil {
		return err
	}
	if name != "" {
		for _, p := range list {
			if p == name {
				profile = name
				return nil
			}
		}
		if len(list) == 0 {
			return errNotPaired
		}
		return fmt.Errorf("no pairing named %q (paired: %s)", name, strings.Join(list, ", "))
	}
	switch len(list) {
	case 0:
		return errNotPaired
	case 1:
		profile = list[0]
		return nil
	default:
		return fmt.Errorf("paired with several baguettes (%s): choose one with --as NAME", strings.Join(list, ", "))
	}
}

// defaultProfileName for a new pairing: "baguette" for the first one (what
// a single-host setup has always been called), else baguette-<host>.
func defaultProfileName(serverHostname string, existing []string) string {
	if len(existing) == 0 {
		return "baguette"
	}
	label := strings.Trim(regexp.MustCompile(`[^a-z0-9]+`).ReplaceAllString(strings.ToLower(serverHostname), "-"), "-")
	if label == "" {
		label = "host"
	}
	if len(label) > 30 {
		label = label[:30]
	}
	return "baguette-" + label
}
