package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProfilesLifecycle(t *testing.T) {
	home := t.TempDir()
	t.Setenv("BAGUETTE_LINK_HOME", home)
	profile = ""
	if err := useProfile(""); err != errNotPaired {
		t.Fatalf("no pairings: want errNotPaired, got %v", err)
	}

	save := func(name, host, fp string) {
		profile = name
		if err := saveConfig(&Config{Host: host, Port: 47620, ServerFP: fp, ServerName: host}); err != nil {
			t.Fatal(err)
		}
		if err := writePrivate("token", []byte("bgl_"+name)); err != nil {
			t.Fatal(err)
		}
	}
	save("baguette", "192.168.0.121", strings.Repeat("a", 64))

	// One pairing: chosen without --as; its config carries its name as MCP name.
	if err := useProfile(""); err != nil || profile != "baguette" {
		t.Fatalf("single: %v %q", err, profile)
	}
	c, _ := loadConfig()
	if c.McpName != "baguette" {
		t.Fatalf("mcp name %q", c.McpName)
	}

	save("baguette-idle", "192.168.0.124", strings.Repeat("b", 64))
	if err := useProfile(""); err == nil || !strings.Contains(err.Error(), "--as") {
		t.Fatalf("several pairings must ask for --as, got %v", err)
	}
	if err := useProfile("baguette-idle"); err != nil {
		t.Fatal(err)
	}
	if tok, _ := loadToken(); tok != "bgl_baguette-idle" {
		t.Fatalf("profiles must keep separate tokens, got %q", tok)
	}
	if err := useProfile("nope"); err == nil || !strings.Contains(err.Error(), "baguette, baguette-idle") {
		t.Fatalf("unknown name should list the paired ones: %v", err)
	}

	// Re-pairing the same baguette reuses its name; a new one gets baguette-<host>.
	if n, _ := chooseProfileName("", strings.Repeat("b", 64), "IDLE-PC"); n != "baguette-idle" {
		t.Fatalf("same server → same profile, got %q", n)
	}
	if n, _ := chooseProfileName("", strings.Repeat("c", 64), "Lenovo PC"); n != "baguette-lenovo-pc" {
		t.Fatalf("new server name %q", n)
	}
	if _, err := chooseProfileName("bad name!", "", ""); err == nil {
		t.Fatal("invalid --as must be refused")
	}

	profile = "baguette"
	if err := removeConfig(); err != nil {
		t.Fatal(err)
	}
	if list, _ := profiles(); len(list) != 1 || list[0] != "baguette-idle" {
		t.Fatalf("after removing one: %v", list)
	}
}

func TestLegacyPairingMigrates(t *testing.T) {
	home := t.TempDir()
	t.Setenv("BAGUETTE_LINK_HOME", home)
	profile = ""
	cfg := `{"host":"192.168.0.121","port":47620,"server_fingerprint":"` + strings.Repeat("a", 64) + `","mcp_name":"baguette"}`
	for f, body := range map[string]string{"config.json": cfg, "token": "bgl_x", "client.crt": "c", "client.key": "k"} {
		if err := os.WriteFile(filepath.Join(home, f), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := useProfile(""); err != nil || profile != "baguette" {
		t.Fatalf("legacy pairing should become profile baguette: %v %q", err, profile)
	}
	if _, err := os.Stat(filepath.Join(home, "hosts", "baguette", "token")); err != nil {
		t.Fatal("token not moved")
	}
	if _, err := os.Stat(filepath.Join(home, "config.json")); !os.IsNotExist(err) {
		t.Fatal("old file left behind")
	}
}

func TestDefaultProfileName(t *testing.T) {
	if defaultProfileName("DESKTOP-1N3G49F", nil) != "baguette" {
		t.Fatal("first pairing keeps the plain name")
	}
	if got := defaultProfileName("DESKTOP-1N3G49F", []string{"baguette"}); got != "baguette-desktop-1n3g49f" {
		t.Fatal(got)
	}
}

func TestMcpAddArgsNameTheProfile(t *testing.T) {
	a := mcpAddArgs("baguette-idle")
	if a[5] != "baguette-idle" || a[len(a)-2] != "--as" || a[len(a)-1] != "baguette-idle" {
		t.Fatalf("%v", a)
	}
}
