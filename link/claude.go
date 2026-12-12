package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Registering baguette-link with Claude Code. Syntax checked against
// `claude mcp add --help` (12/2026): `claude mcp add [options] <name>
// <commandOrUrl> [args...]`, `-s/--scope user`, stdio by default, and `--`
// before the command so its own flags aren't parsed as claude's.

func selfPath() string {
	p, err := os.Executable()
	if err != nil {
		return "baguette-link"
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		p = r
	}
	return p
}

func mcpAddArgs(name string) []string {
	return []string{"claude", "mcp", "add", "--scope", "user", name, "--", selfPath(), "mcp", "--as", name}
}

func runClaude(args ...string) (string, error) {
	bin, err := exec.LookPath("claude")
	if err != nil {
		return "", fmt.Errorf("claude not found on PATH")
	}
	var out bytes.Buffer
	cmd := exec.Command(bin, args...)
	cmd.Stdout = &out
	cmd.Stderr = &out
	err = cmd.Run()
	return out.String(), err
}

// registeredHere: whether <name> at user scope is this tool (and not, say,
// baguette's own local MCP server on a Windows machine running the app).
func registeredHere(name string) (exists bool, ours bool) {
	out, err := runClaude("mcp", "get", name)
	if err != nil {
		return false, false
	}
	return true, strings.Contains(out, "baguette-link")
}

func registerWithClaude(name string) error {
	if _, err := exec.LookPath("claude"); err != nil {
		fmt.Printf("Claude Code is not on PATH. Register later with:\n  %s\n", strings.Join(mcpAddArgs(name), " "))
		return nil
	}
	exists, ours := registeredHere(name)
	if exists && !ours {
		fmt.Printf("An MCP server named %q already exists and is not baguette-link (on a PC running baguette it is the app's own).\n", name)
		fmt.Printf("Left it alone. Pair again with --as baguette-remote, or register by hand:\n  %s\n",
			strings.Join(mcpAddArgs("baguette-remote"), " "))
		return nil
	}
	if exists {
		_, _ = runClaude("mcp", "remove", "--scope", "user", name)
	}
	args := mcpAddArgs(name)[1:]
	out, err := runClaude(args...)
	if err != nil {
		return fmt.Errorf("claude mcp add failed: %v\n%s", err, out)
	}
	fmt.Printf("Registered with Claude Code (user scope) as %q. Check with: claude mcp list\n", name)
	fmt.Printf("Tools: mcp__%s__list_tabs, send, get_result, tail. To allow them without prompts add \"mcp__%s__*\" to permissions.allow.\n", name, name)
	return nil
}

func unregisterFromClaude(name string) {
	if _, err := exec.LookPath("claude"); err != nil {
		return
	}
	exists, ours := registeredHere(name)
	if !exists {
		return
	}
	if !ours {
		fmt.Printf("MCP server %q is not baguette-link; left it registered.\n", name)
		return
	}
	if out, err := runClaude("mcp", "remove", "--scope", "user", name); err != nil {
		fmt.Printf("claude mcp remove failed: %v\n%s", err, out)
		return
	}
	fmt.Printf("Removed %q from Claude Code.\n", name)
}
