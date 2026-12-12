package main

import (
	"bufio"
	"crypto/hmac"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// `baguette-link pair` (docs/link-protocol.md §5.3): find baguette, run
// CPace with the code the user reads off baguette's screen, wait for 核准,
// store the token + pins, register the MCP server with Claude Code.

var codeRE = regexp.MustCompile(`^\d{6}$`)

func cmdPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ExitOnError)
	host := fs.String("host", "", "baguette address, host[:port] (default: find it with mDNS)")
	name := fs.String("name", "", "how this device is shown in baguette (default: hostname)")
	as := fs.String("as", "", "name for this baguette here: the MCP server name, tools appear as mcp__<name>__* (default: baguette, or baguette-<host> when another is paired)")
	mcpName := fs.String("mcp-name", "", "same as --as (older name)")
	noRegister := fs.Bool("no-register", false, "do not run `claude mcp add`")
	_ = fs.Parse(args)

	devName := *name
	if devName == "" {
		devName, _ = os.Hostname()
	}
	if devName == "" {
		devName = "baguette-link"
	}

	target, err := pickTarget(*host)
	if err != nil {
		return err
	}

	certPEM, keyPEM, clientFP, err := newClientCert("baguette-link-" + devName)
	if err != nil {
		return err
	}
	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return err
	}

	// First contact: nothing pinned. Read hello and the certificate it shows.
	probe := newLinkClient(target.Host, target.Port, &cert, "", "", 10*time.Second)
	var hello struct {
		Hostname   string `json:"hostname"`
		AppVersion string `json:"app_version"`
		Protocol   int    `json:"protocol_version"`
		MinProto   int    `json:"min_protocol_version"`
	}
	if err := probe.doJSON("GET", "/link/v1/hello", nil, &hello); err != nil {
		return fmt.Errorf("cannot reach baguette at %s: %w (is 節點連線 on in baguette → 內網裝置?)", target.addr(), err)
	}
	if protocolVersion < hello.MinProto || protocolVersion > hello.Protocol {
		return fmt.Errorf("protocol %d not supported by that baguette (%d–%d): %s", protocolVersion, hello.MinProto, hello.Protocol,
			protocolAdvice(map[string]any{"server_protocol": float64(hello.Protocol), "min_protocol": float64(hello.MinProto)}))
	}
	serverFP := probe.observedFP()
	want := *as
	if want == "" {
		want = *mcpName
	}
	pname, err := chooseProfileName(want, serverFP, hello.Hostname)
	if err != nil {
		return err
	}
	if target.FP != "" && target.FP != serverFP {
		return errors.New("the certificate on that address differs from the one mDNS announced; refusing")
	}
	fmt.Printf("Found baguette %s on %s (version %s)\n", hello.Hostname, target.addr(), hello.AppVersion)
	fmt.Printf("Server certificate %s\n", shortFP(serverFP))

	// From here on the connection is pinned to what we just saw; CPace below
	// proves it is the baguette whose screen shows the code.
	c := newLinkClient(target.Host, target.Port, &cert, serverFP, "", 40*time.Second)
	var start struct {
		RequestID string `json:"request_id"`
		Nonce     string `json:"nonce"`
		ExpiresAt int64  `json:"expires_at"`
	}
	if err := c.doJSON("POST", "/link/v1/pair/start", map[string]any{"device_name": devName, "protocol_version": protocolVersion}, &start); err != nil {
		return err
	}
	nonce, err := base64.StdEncoding.DecodeString(start.Nonce)
	if err != nil || len(nonce) != 16 {
		return errors.New("bad nonce from server")
	}
	sid, err := linkSid(nonce, serverFP, clientFP)
	if err != nil {
		return err
	}
	fmt.Printf("baguette now shows a 6-digit code for \"%s\" (client certificate %s).\n", devName, shortFP(clientFP))

	in := bufio.NewReader(os.Stdin)
	var isk []byte
	for attempt := 1; ; attempt++ {
		fmt.Print("Enter the code: ")
		line, rerr := in.ReadString('\n')
		code := strings.TrimSpace(line)
		if !codeRE.MatchString(code) {
			if rerr != nil {
				return errors.New("no code entered")
			}
			fmt.Println("The code is 6 digits.")
			continue
		}
		st := cpaceStart(code, sid)
		var fin struct {
			Share   string `json:"share"`
			Confirm string `json:"confirm"`
		}
		if err := c.doJSON("POST", "/link/v1/pair/finish", map[string]any{"request_id": start.RequestID, "share": base64.StdEncoding.EncodeToString(st.share)}, &fin); err != nil {
			return pairErr(err)
		}
		theirs, _ := base64.StdEncoding.DecodeString(fin.Share)
		k, err := cpaceFinish(st, theirs, sid, st.share, theirs)
		if err != nil {
			return err
		}
		want := pairMac(k, "responder", start.RequestID)
		got, _ := base64.StdEncoding.DecodeString(fin.Confirm)
		if hmac.Equal(want, got) {
			isk = k
			break
		}
		fmt.Printf("Wrong code (attempt %d of 5).\n", attempt)
		if attempt >= 5 || rerr != nil {
			return errors.New("pairing failed: wrong code")
		}
	}
	var conf struct {
		Status string `json:"status"`
	}
	if err := c.doJSON("POST", "/link/v1/pair/confirm", map[string]any{"request_id": start.RequestID, "confirm": base64.StdEncoding.EncodeToString(pairMac(isk, "initiator", start.RequestID))}, &conf); err != nil {
		return pairErr(err)
	}
	fmt.Println("Code accepted. Press 核准 in baguette to finish…")

	var grant struct {
		Status   string `json:"status"`
		DeviceID string `json:"device_id"`
		Token    string `json:"token"`
	}
	for {
		if err := c.doJSON("POST", "/link/v1/pair/wait", map[string]any{"request_id": start.RequestID}, &grant); err != nil {
			return pairErr(err)
		}
		if grant.Status != "pending" {
			break
		}
	}
	switch grant.Status {
	case "approved":
	case "denied":
		return errors.New("baguette declined the pairing")
	case "locked":
		return errors.New("too many wrong codes; start again")
	default:
		return errors.New("the pairing request expired; start again")
	}

	profile = pname
	if err := writePrivate("client.crt", certPEM); err != nil {
		return err
	}
	if err := writePrivate("client.key", keyPEM); err != nil {
		return err
	}
	if err := writePrivate("token", []byte(grant.Token)); err != nil {
		return err
	}
	cfg := &Config{
		Host: target.Host, Port: target.Port, ServerFP: serverFP, ServerName: hello.Hostname,
		DeviceID: grant.DeviceID, DeviceName: devName, McpName: pname, PairedAt: time.Now().UTC(),
	}
	if err := saveConfig(cfg); err != nil {
		return err
	}
	d, _ := dataDir()
	fmt.Printf("Paired with %s as %q. Saved in %s.\n", hello.Hostname, pname, d)
	fmt.Println("In baguette → 內網裝置, tick which accounts this device may use (it sees none until you do).")

	if *noRegister {
		fmt.Printf("Register it yourself with:\n  %s\n", strings.Join(mcpAddArgs(pname), " "))
		return nil
	}
	return registerWithClaude(pname)
}

// chooseProfileName: the name asked for; else the profile already paired
// with this same baguette (pairing again replaces it); else a new default.
func chooseProfileName(want, serverFP, serverHostname string) (string, error) {
	if want != "" {
		return want, validProfileName(want)
	}
	list, err := profiles()
	if err != nil {
		return "", err
	}
	for _, p := range list {
		if c, err := loadConfigOf(p); err == nil && c.ServerFP == serverFP {
			return p, nil
		}
	}
	name := defaultProfileName(serverHostname, list)
	taken := map[string]bool{}
	for _, p := range list {
		taken[p] = true
	}
	for i := 2; taken[name]; i++ {
		name = fmt.Sprintf("%s-%d", defaultProfileName(serverHostname, list), i)
	}
	return name, nil
}

func pairErr(err error) error {
	var he *httpStatusError
	if errors.As(err, &he) {
		switch he.Status {
		case 403:
			return errors.New("baguette refused: wrong code")
		case 410:
			return errors.New("the code expired (2 minutes); start again")
		case 423:
			return errors.New("too many wrong codes; this request is locked, start again")
		case 426:
			return errors.New(protocolAdvice(he.Body))
		case 429:
			return errors.New("baguette has too many pairing requests open; try again in a minute")
		}
	}
	return err
}

func pickTarget(host string) (*found, error) {
	if host != "" {
		h, p, err := net.SplitHostPort(host)
		if err != nil {
			h, p = host, strconv.Itoa(defaultPort)
		}
		port, err := strconv.Atoi(p)
		if err != nil || port <= 0 || port > 65535 {
			return nil, fmt.Errorf("bad port in %q", host)
		}
		return &found{Host: h, Port: port}, nil
	}
	fmt.Println("Looking for baguette on the LAN (mDNS)…")
	list, err := discover(3 * time.Second)
	if len(list) == 0 {
		if err != nil {
			return nil, fmt.Errorf("mDNS: %w; give the address with --host <ip>", err)
		}
		return nil, errors.New("no baguette found. Turn on 節點連線 in baguette → 內網裝置, or give --host <ip>")
	}
	if len(list) == 1 {
		return &list[0], nil
	}
	fmt.Println("Several baguettes answered:")
	for i, f := range list {
		fmt.Printf("  %d) %s  %s  fp %s\n", i+1, f.Hostname, f.addr(), shortFP(f.FP))
	}
	fmt.Print("Which one? ")
	var n int
	if _, err := fmt.Scanln(&n); err != nil || n < 1 || n > len(list) {
		return nil, errors.New("no choice made")
	}
	return &list[n-1], nil
}

const defaultPort = 47620
