package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Where baguette-link keeps its pairing (docs/link-protocol.md §9):
// ~/.config/baguette-link (Linux, macOS; $XDG_CONFIG_HOME if set) or
// %APPDATA%\baguette-link (Windows). Directory 0700, files 0600. The token
// lives in its own file and is never printed.

type Config struct {
	Host       string    `json:"host"`
	Port       int       `json:"port"`
	ServerFP   string    `json:"server_fingerprint"`
	ServerName string    `json:"server_hostname"`
	DeviceID   string    `json:"device_id"`
	DeviceName string    `json:"device_name"`
	McpName    string    `json:"mcp_name"`
	PairedAt   time.Time `json:"paired_at"`
}

func configDir() (string, error) {
	if d := os.Getenv("BAGUETTE_LINK_HOME"); d != "" { // tests, or a second identity
		return d, nil
	}
	if runtime.GOOS == "windows" {
		if a := os.Getenv("APPDATA"); a != "" {
			return filepath.Join(a, "baguette-link"), nil
		}
	}
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" {
		return filepath.Join(x, "baguette-link"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "baguette-link"), nil
}

// ensureDir creates the current profile's directory; it and the config
// dir above it are 0700.
func ensureDir() (string, error) {
	d, err := dataDir()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(d, 0o700); err != nil {
		return "", err
	}
	base, _ := configDir()
	for _, x := range []string{base, filepath.Join(base, "hosts"), d} {
		_ = os.Chmod(x, 0o700)
	}
	return d, nil
}

func writePrivate(name string, data []byte) error {
	d, err := ensureDir()
	if err != nil {
		return err
	}
	p := filepath.Join(d, name)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	return os.Rename(tmp, p)
}

func readPrivate(name string) ([]byte, error) {
	d, err := dataDir()
	if err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(d, name))
}

var errNotPaired = errors.New("not paired yet: run `baguette-link pair`")

func loadConfig() (*Config, error) {
	b, err := readPrivate("config.json")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, errNotPaired
		}
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, err
	}
	if c.ServerFP == "" || c.Host == "" {
		return nil, errNotPaired
	}
	// The profile name IS the MCP server name.
	c.McpName = profile
	return &c, nil
}

// loadConfigOf reads another profile's config without switching to it.
func loadConfigOf(name string) (*Config, error) {
	prev := profile
	profile = name
	defer func() { profile = prev }()
	return loadConfig()
}

func saveConfig(c *Config) error {
	b, _ := json.MarshalIndent(c, "", "  ")
	return writePrivate("config.json", b)
}

func loadToken() (string, error) {
	b, err := readPrivate("token")
	if err != nil {
		return "", errNotPaired
	}
	return strings.TrimSpace(string(b)), nil
}

func loadClientCert() (tls.Certificate, error) {
	crt, err := readPrivate("client.crt")
	if err != nil {
		return tls.Certificate{}, errNotPaired
	}
	key, err := readPrivate("client.key")
	if err != nil {
		return tls.Certificate{}, errNotPaired
	}
	return tls.X509KeyPair(crt, key)
}

// newClientCert makes a self-signed ECDSA P-256 certificate (not saved yet).
func newClientCert(cn string) (certPEM, keyPEM []byte, fp string, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, "", err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-24 * time.Hour),
		NotAfter:     time.Now().AddDate(20, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, "", err
	}
	kder, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, "", err
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kder})
	return certPEM, keyPEM, fingerprint(der), nil
}

func fingerprint(der []byte) string {
	h := sha256.Sum256(der)
	return hex.EncodeToString(h[:])
}

func shortFP(fp string) string {
	if len(fp) < 16 {
		return fp
	}
	return fp[0:4] + ":" + fp[4:8] + ":" + fp[8:12] + ":" + fp[12:16]
}

func removeConfig() error {
	d, err := dataDir()
	if err != nil {
		return err
	}
	for _, f := range []string{"config.json", "token", "client.crt", "client.key"} {
		if err := os.Remove(filepath.Join(d, f)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	_ = os.Remove(d) // only if empty
	return nil
}
