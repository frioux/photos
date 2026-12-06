package models

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T, body []byte) (Set, *Store, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "f", time.Time{}, strings.NewReader(string(body)))
	}))
	t.Cleanup(srv.Close)
	sum := sha256.Sum256(body)
	set := Set{Name: "t", Files: []File{{"f.bin", srv.URL, int64(len(body)), hex.EncodeToString(sum[:])}}}
	return set, &Store{Dir: t.TempDir()}, srv
}

func TestEnsureAndVerify(t *testing.T) {
	set, st, _ := fixture(t, []byte(strings.Repeat("abc", 100000)))
	if st.Present(set) {
		t.Fatal("present before download")
	}
	if err := st.Ensure(context.Background(), set); err != nil {
		t.Fatal(err)
	}
	if !st.Present(set) {
		t.Fatal("missing after download")
	}
	if err := st.Verify(set); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(st.Path(set, "f.bin"), []byte(strings.Repeat("abd", 100000)), 0o644)
	if err := st.Verify(set); err == nil || !strings.Contains(err.Error(), "sha256") {
		t.Fatalf("want checksum error, got %v", err)
	}
}

func TestResume(t *testing.T) {
	body := []byte(strings.Repeat("0123456789", 50000))
	set, st, _ := fixture(t, body)
	p := st.Path(set, "f.bin")
	os.MkdirAll(p[:strings.LastIndex(p, "/")], 0o755)
	os.WriteFile(p+".part", body[:123456], 0o644)
	if err := st.Ensure(context.Background(), set); err != nil {
		t.Fatal(err)
	}
	if err := st.Verify(set); err != nil {
		t.Fatal(err)
	}
}

func TestCorruptPartIsDiscarded(t *testing.T) {
	body := []byte(strings.Repeat("0123456789", 5000))
	set, st, _ := fixture(t, body)
	p := st.Path(set, "f.bin")
	os.MkdirAll(p[:strings.LastIndex(p, "/")], 0o755)
	bad := append([]byte(nil), body[:1000]...)
	bad[5] = 'X'
	os.WriteFile(p+".part", bad, 0o644)
	if err := st.Ensure(context.Background(), set); err == nil {
		t.Fatal("expected checksum failure")
	}
	if _, err := os.Stat(p + ".part"); err == nil {
		t.Fatal("corrupt part kept")
	}
	if err := st.Ensure(context.Background(), set); err != nil {
		t.Fatalf("retry: %v", err)
	}
}

func TestRegistry(t *testing.T) {
	seen := map[string]bool{}
	for _, s := range All() {
		if seen[s.Name] {
			t.Fatalf("duplicate %s", s.Name)
		}
		seen[s.Name] = true
		for _, f := range s.Files {
			if len(f.SHA256) != 64 || f.Size <= 0 || !strings.Contains(f.URL, "/resolve/") {
				t.Errorf("%s/%s: bad pin", s.Name, f.Name)
			}
		}
	}
	if _, err := Lookup("nope"); err == nil {
		t.Fatal("expected error")
	}
}

func TestDownloadErrorWithoutCause(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	body := []byte("abc")
	sum := sha256.Sum256(body)
	set := Set{Name: "t", Files: []File{{"f.bin", url, int64(len(body)), hex.EncodeToString(sum[:])}}}
	st := &Store{Dir: t.TempDir(), Client: &http.Client{}}
	if err := st.Ensure(context.Background(), set); err == nil {
		t.Fatal("expected an error from a closed port")
	}
}
