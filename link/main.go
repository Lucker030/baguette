// baguette-link connects Claude Code on a LAN machine to baguette's MCP
// server, so it can hand prompts to AI tabs running inside baguette on
// another PC. Protocol: docs/link-protocol.md in the baguette repo.
package main

import (
	"fmt"
	"os"
)

// version is set at build time (-ldflags "-X main.version=1.2.3").
var version = "dev"

const usage = `baguette-link — use baguette's AI tabs from this machine's Claude Code

Usage:
  baguette-link pair [--host IP[:PORT]] [--as NAME] [--name DEVICE] [--no-register]
  baguette-link mcp --as NAME   (run by Claude Code; stdio MCP server)
  baguette-link status [--as NAME]
  baguette-link unpair [--as NAME | --all]
  baguette-link update
  baguette-link version
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "pair":
		err = cmdPair(os.Args[2:])
	case "mcp":
		err = cmdMcp(os.Args[2:])
	case "status":
		err = cmdStatus(os.Args[2:])
	case "unpair":
		err = cmdUnpair(os.Args[2:])
	case "update":
		err = cmdUpdate(os.Args[2:])
	case "version", "--version", "-v":
		fmt.Printf("baguette-link %s (protocol %d)\n", version, protocolVersion)
	case "help", "--help", "-h":
		fmt.Print(usage)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "baguette-link:", err)
		os.Exit(1)
	}
}
