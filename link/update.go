package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// `baguette-link update`: the latest GitHub Release of Lucker030/baguette
// (the same release as the baguette installer, so the app's own updater keeps
// reading /releases/latest), the asset for this OS/arch, checked against
// SHA256SUMS before it replaces this executable.

const releasesAPI = "https://api.github.com/repos/Lucker030/baguette/releases/latest"

func assetName() string {
	n := fmt.Sprintf("baguette-link-%s-%s", runtime.GOOS, runtime.GOARCH)
	if runtime.GOOS == "windows" {
		n += ".exe"
	}
	return n
}

type release struct {
	TagName string `json:"tag_name"`
	Assets  []struct {
		Name string `json:"name"`
		URL  string `json:"browser_download_url"`
	} `json:"assets"`
}

func httpGet(url string, limit int64) ([]byte, error) {
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("User-Agent", "baguette-link/"+version)
	req.Header.Set("Accept", "application/vnd.github+json")
	c := &http.Client{Timeout: 2 * time.Minute}
	res, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("%s: HTTP %d", url, res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, limit))
}

// parseSums reads `sha256sum` output: "<hex>  <name>" (or " *<name>").
func parseSums(b []byte) map[string]string {
	out := map[string]string{}
	sc := bufio.NewScanner(strings.NewReader(string(b)))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) == 2 && len(f[0]) == 64 {
			out[strings.TrimPrefix(f[1], "*")] = strings.ToLower(f[0])
		}
	}
	return out
}

func cmdUpdate(_ []string) error {
	b, err := httpGet(releasesAPI, 4<<20)
	if err != nil {
		return err
	}
	var rel release
	if err := json.Unmarshal(b, &rel); err != nil {
		return err
	}
	latest := strings.TrimPrefix(rel.TagName, "v")
	if latest == strings.TrimPrefix(version, "v") {
		fmt.Printf("Already the latest (%s).\n", version)
		return nil
	}
	var binURL, sumsURL string
	for _, a := range rel.Assets {
		switch a.Name {
		case assetName():
			binURL = a.URL
		case "SHA256SUMS":
			sumsURL = a.URL
		}
	}
	if binURL == "" || sumsURL == "" {
		return fmt.Errorf("release %s has no %s (or no SHA256SUMS)", rel.TagName, assetName())
	}
	sumsRaw, err := httpGet(sumsURL, 1<<20)
	if err != nil {
		return err
	}
	want := parseSums(sumsRaw)[assetName()]
	if want == "" {
		return fmt.Errorf("SHA256SUMS lists no %s", assetName())
	}
	bin, err := httpGet(binURL, 200<<20)
	if err != nil {
		return err
	}
	h := sha256.Sum256(bin)
	if got := hex.EncodeToString(h[:]); got != want {
		return fmt.Errorf("checksum mismatch for %s: got %s, SHA256SUMS says %s — not installed", assetName(), got, want)
	}
	if err := replaceSelf(bin); err != nil {
		return err
	}
	fmt.Printf("Updated %s → %s (sha256 verified).\n", version, latest)
	return nil
}

// replaceSelf swaps the running executable. On Unix a rename over it is
// atomic and the running process keeps its inode. Windows won't overwrite a
// running .exe but will rename it, so the old one moves aside to .old.
func replaceSelf(bin []byte) error {
	self := selfPath()
	dir := filepath.Dir(self)
	tmp := filepath.Join(dir, "."+filepath.Base(self)+".new")
	if err := os.WriteFile(tmp, bin, 0o755); err != nil {
		return fmt.Errorf("cannot write next to %s (%v); run update with permission to that folder", self, err)
	}
	if runtime.GOOS == "windows" {
		old := self + ".old"
		_ = os.Remove(old)
		if err := os.Rename(self, old); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		if err := os.Rename(tmp, self); err != nil {
			_ = os.Rename(old, self)
			return err
		}
		return nil
	}
	if err := os.Rename(tmp, self); err != nil {
		_ = os.Remove(tmp)
		return errors.New("could not replace " + self + ": " + err.Error())
	}
	return nil
}
