package cloud

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

// ErrTooLarge is returned by Download when the file is over the cap.
var ErrTooLarge = errors.New("the file is over the size cap")

// StatusError is a Download answered with an HTTP status that is not 200.
type StatusError struct{ Status int }

func (e *StatusError) Error() string { return fmt.Sprintf("HTTP %d", e.Status) }

// Download streams the body of a plain GET (a Dropbox temporary link) into a new
// temporary file in dir and returns its path; the caller removes it. It sends no
// credentials, gives up after timeout, and stops at limit bytes (ErrTooLarge).
// Errors never carry the URL, which is a secret.
func Download(ctx context.Context, rawURL, dir string, limit int64, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", errors.New("bad download link")
	}
	res, err := (&http.Client{}).Do(req)
	if err != nil {
		return "", cleanErr(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", &StatusError{res.StatusCode}
	}
	if res.ContentLength > limit {
		return "", ErrTooLarge
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(dir, "original-*")
	if err != nil {
		return "", err
	}
	n, err := io.Copy(f, io.LimitReader(res.Body, limit+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > limit {
		err = ErrTooLarge
	}
	if err == nil && res.ContentLength >= 0 && n != res.ContentLength {
		err = io.ErrUnexpectedEOF
	}
	if err != nil {
		os.Remove(f.Name())
		return "", cleanErr(err)
	}
	return f.Name(), nil
}
