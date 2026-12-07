package cloud

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestDownloadCapsAndNeverShowsTheLink(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			io.WriteString(w, strings.Repeat("x", 100))
		case "/big":
			w.Write(make([]byte, 5000)) // length known
		case "/stream":
			w.(http.Flusher).Flush() // chunked: length unknown
			for i := 0; i < 10; i++ {
				w.Write(make([]byte, 1000))
			}
		case "/gone":
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	dir := t.TempDir()
	p, err := Download(t.Context(), srv.URL+"/ok", dir, 1000, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(p); st.Size() != 100 {
		t.Fatal("short file")
	}
	for _, path := range []string{"/big", "/stream"} {
		if _, err := Download(t.Context(), srv.URL+path, dir, 1000, time.Second); !errors.Is(err, ErrTooLarge) {
			t.Errorf("%s: %v", path, err)
		}
	}
	var se *StatusError
	if _, err := Download(t.Context(), srv.URL+"/gone?token=SECRET", dir, 1000, time.Second); !errors.As(err, &se) || se.Status != 404 {
		t.Errorf("%v", err)
	}
	srv.Close()
	_, err = Download(t.Context(), srv.URL+"/ok?token=SECRET", dir, 1000, time.Second)
	if err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Errorf("the link is in the error: %v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("%d files left, only the good one should stay", len(entries))
	}
}

func TestCallErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(401)
			return
		}
		io.WriteString(w, `{"error":{"code":"conflict","message":"claimed again"}}`)
	}))
	defer srv.Close()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	c, _ := New(srv.URL, "good", Options{}, log)
	err := c.Call(context.Background(), "Finish", nil, nil)
	if !IsCode(err, "conflict") || Temporary(err) {
		t.Errorf("%v", err)
	}
	c, _ = New(srv.URL, "bad", Options{}, log)
	if err := c.Call(context.Background(), "Claim", nil, nil); !IsCode(err, "unauthorized") || Temporary(err) {
		t.Errorf("%v", err)
	}
	srv.Close()
	if err := c.Call(context.Background(), "Claim", nil, nil); !Temporary(err) || IsCode(err, "unauthorized") {
		t.Errorf("a refused connection is temporary: %v", err)
	}
	if !Temporary(&Error{Code: "unavailable"}) || !Temporary(&Error{Code: "internal"}) || Temporary(&Error{Code: "not_found"}) || Temporary(&Error{Code: "invalid"}) {
		t.Error("classification")
	}
	if _, err := New("not a url", "t", Options{}, log); err == nil {
		t.Error("a bad URL was accepted")
	}
}

func TestGetSource(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/runner/source" || r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(401)
			return
		}
		w.Write(make([]byte, 100))
	}))
	defer srv.Close()
	c, err := New(srv.URL, "tok", Options{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if data, err := c.GetSource(t.Context(), 1000); err != nil || len(data) != 100 {
		t.Errorf("%d bytes, %v", len(data), err)
	}
	if _, err := c.GetSource(t.Context(), 50); err == nil {
		t.Error("an answer over the cap was taken")
	}
	bad, _ := New(srv.URL, "wrong", Options{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if _, err := bad.GetSource(t.Context(), 1000); !IsCode(err, "unauthorized") {
		t.Errorf("err = %v", err)
	}
	if c.Source() != "" {
		t.Error("a source from nowhere")
	}
	c.SetSource("abc")
	c.SetSource("")
	if c.Source() != "abc" {
		t.Errorf("source = %q", c.Source())
	}
}
