// Package cloud is the runner's side of the Worker's protocol (cloud/RUNNER.md):
// the RPC over a hibernating WebSocket, with a fallback to POST /runner/rpc, and
// the byte routes. Every request has a deadline and every body a size cap.
package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	// maxFrame is the largest call sent over the socket; a larger one goes by HTTP.
	maxFrame = 1 << 20
	// maxReply caps a reply, whichever way it comes: the biggest is a PullFaces page of
	// 1000 faces, about 3 MB.
	maxReply = 32 << 20
)

// Options tune timing; zero values are the protocol's. Tests shorten them.
type Options struct {
	CallTimeout time.Duration // per call (default 60 s)
	PingEvery   time.Duration // default 15 s
	Silence     time.Duration // nothing at all from the Worker for this long drops the socket (default 45 s)
	MinBackoff  time.Duration // default 1 s
	MaxBackoff  time.Duration // default 1 minute
	PollTimeout time.Duration // deadline of one long poll, past the Worker's 25 s hold (default 40 s)
}

func (o Options) withDefaults() Options {
	def := func(d *time.Duration, v time.Duration) {
		if *d == 0 {
			*d = v
		}
	}
	def(&o.CallTimeout, time.Minute)
	def(&o.PingEvery, 15*time.Second)
	def(&o.Silence, 45*time.Second)
	def(&o.MinBackoff, time.Second)
	def(&o.MaxBackoff, time.Minute)
	def(&o.PollTimeout, 40*time.Second)
	return o
}

// Error is an error the Worker answered: {"error": {"code", "message"}}. Code is
// one of invalid, not_found, conflict, unavailable, internal, or unauthorized
// (an HTTP 401, which has no body in the protocol's shape).
type Error struct{ Code, Message string }

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// IsCode reports whether err is a Worker error with the code.
func IsCode(err error, code string) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == code
}

// Temporary reports whether trying again later may succeed: a network failure, a
// 5xx, or the Worker's unavailable and internal. invalid, not_found, conflict and
// unauthorized will not change by waiting.
func Temporary(err error) bool {
	var e *Error
	if errors.As(err, &e) {
		return e.Code == "unavailable" || e.Code == "internal"
	}
	return err != nil
}

// Client talks to one Worker.
type Client struct {
	base, token string
	opt         Options
	http        *http.Client
	log         *slog.Logger
	wake        chan struct{}
	source      atomic.Value // string: the source id the Worker last said it carries

	mu   sync.Mutex
	sock *socket
}

// New makes a client for the Worker at base ("https://host"). The token is the
// bearer secret; it is sent only to base and never logged.
func New(base, token string, opt Options, log *slog.Logger) (*Client, error) {
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, fmt.Errorf("cloud url %q: expected https://host", base)
	}
	if token == "" {
		return nil, errors.New("no runner token")
	}
	return &Client{
		base: strings.TrimRight(base, "/"), token: token, opt: opt.withDefaults(), log: log,
		http: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		wake: make(chan struct{}, 1),
	}, nil
}

// Wake is signalled when the Worker pushes {"wake":true} and on every (re)connect
// of the socket: the cue to Claim.
func (c *Client) Wake() <-chan struct{} { return c.wake }

// Source is the runner source id the Worker last named (in a Claim or Report answer, or pushed over the socket), or "".
func (c *Client) Source() string {
	s, _ := c.source.Load().(string)
	return s
}

// SetSource records the id the Worker named, however it came; an empty one (an older Worker) changes nothing. News of
// another id signals Wake, since the loop looks at what is wanted only at the top of a round: an id that came with an
// empty Claim would otherwise wait for the next one, and the pushes that repeat it are no news.
func (c *Client) SetSource(id string) {
	if id == "" {
		return
	}
	if old, _ := c.source.Swap(id).(string); old != id {
		c.notify()
	}
}

func (c *Client) notify() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *Client) socket() *socket {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sock
}

type request struct {
	ID     *int64 `json:"id,omitempty"`
	Method string `json:"method"`
	Args   any    `json:"args,omitempty"`
}

type reply struct {
	Result json.RawMessage `json:"result"`
	Error  *Error          `json:"error"`
}

// Call makes one RPC and decodes the result into out (which may be nil). It goes
// over the socket when there is one, else by HTTP. A *Error is the Worker's
// answer; any other error is the network's (see Temporary).
func (c *Client) Call(ctx context.Context, method string, args, out any) error {
	ctx, cancel := context.WithTimeout(ctx, c.opt.CallTimeout)
	defer cancel()
	var r reply
	var err error
	sent := false
	if s := c.socket(); s != nil {
		r, sent, err = s.call(ctx, method, args)
	}
	if !sent {
		r, err = c.postRPC(ctx, method, args)
	}
	if err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	if r.Error != nil {
		return fmt.Errorf("%s: %w", method, r.Error)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(r.Result, out); err != nil {
		return fmt.Errorf("%s: undecodable result: %w", method, err)
	}
	return nil
}

func (c *Client) postRPC(ctx context.Context, method string, args any) (reply, error) {
	body, err := json.Marshal(request{Method: method, Args: args})
	if err != nil {
		return reply{}, err
	}
	data, status, err := c.do(ctx, http.MethodPost, "/runner/rpc", "application/json", bytes.NewReader(body), maxReply)
	if err != nil {
		return reply{}, err
	}
	if status != http.StatusOK {
		return reply{}, statusError(status, data)
	}
	var r reply
	if err := json.Unmarshal(data, &r); err != nil {
		return reply{}, fmt.Errorf("the Worker's answer is not JSON: %w", err)
	}
	return r, nil
}

// statusError turns an unexpected HTTP status into an *Error.
func statusError(status int, body []byte) error {
	msg := strings.TrimSpace(string(body))
	if len(msg) > 200 {
		msg = msg[:200]
	}
	msg = fmt.Sprintf("HTTP %d %s", status, msg)
	switch {
	case status == http.StatusUnauthorized:
		return &Error{"unauthorized", "the runner token was refused (HTTP 401)"}
	case status == http.StatusConflict:
		return &Error{"conflict", msg}
	case status == http.StatusNotFound:
		return &Error{"not_found", msg}
	case status == http.StatusRequestEntityTooLarge || status == http.StatusBadRequest:
		return &Error{"invalid", msg}
	case status == http.StatusTooManyRequests || status >= 500:
		return &Error{"unavailable", msg}
	}
	return &Error{"invalid", msg}
}

// do sends one authenticated request to the Worker and reads at most limit bytes
// of the answer.
func (c *Client) do(ctx context.Context, method, path, contentType string, body io.Reader, limit int64) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, 0, cleanErr(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, 0, err
	}
	if int64(len(data)) > limit {
		return nil, 0, fmt.Errorf("the answer is over %d bytes", limit)
	}
	return data, res.StatusCode, nil
}

// cleanErr drops the URL from a transport error: Dropbox's temporary links are
// secrets, and they come through here too.
func cleanErr(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("%s %s: %w", ue.Op, hostOf(ue.URL), ue.Err)
	}
	return err
}

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil {
		return u.Host
	}
	return "?"
}

// ---- bytes ----

// GetThumb downloads the stored thumbnail of a photo (size "lg" or "sm"), at most limit bytes.
func (c *Client) GetThumb(ctx context.Context, dropboxID, size string, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, c.opt.CallTimeout)
	defer cancel()
	data, status, err := c.do(ctx, http.MethodGet, "/runner/thumb/"+url.PathEscape(dropboxID)+"/"+size, "", nil, limit)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, statusError(status, data)
	}
	return data, nil
}

// PutThumb stores a rendered thumbnail for the photo version it was claimed at.
func (c *Client) PutThumb(ctx context.Context, dropboxID, size, version string, jpeg []byte) error {
	return c.put(ctx, "/runner/thumb/"+url.PathEscape(dropboxID)+"/"+size+"?version="+url.QueryEscape(version), "image/jpeg", jpeg)
}

// PutPreview stores the hover clip (an MP4) of a video for the version it was claimed at.
func (c *Client) PutPreview(ctx context.Context, dropboxID, version string, mp4 []byte) error {
	return c.put(ctx, "/runner/preview/"+url.PathEscape(dropboxID)+"?version="+url.QueryEscape(version), "video/mp4", mp4)
}

// PutFace stores the crop of a face StoreFaces returned.
func (c *Client) PutFace(ctx context.Context, faceID int64, jpeg []byte) error {
	return c.put(ctx, fmt.Sprintf("/runner/face/%d", faceID), "image/jpeg", jpeg)
}

func (c *Client) put(ctx context.Context, path, contentType string, body []byte) error {
	ctx, cancel := context.WithTimeout(ctx, c.opt.CallTimeout)
	defer cancel()
	data, status, err := c.do(ctx, http.MethodPut, path, contentType, bytes.NewReader(body), 1<<16)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return statusError(status, data)
	}
	return nil
}

// GetSource downloads the runner's source tarball (GET /runner/source), at most limit bytes. The caller sets the
// deadline and checks the SHA-256 against the id.
func (c *Client) GetSource(ctx context.Context, limit int64) ([]byte, error) {
	data, status, err := c.do(ctx, http.MethodGet, "/runner/source", "", nil, limit)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, statusError(status, data)
	}
	return data, nil
}

// ---- the socket ----

var errDropped = errors.New("the connection to the Worker dropped")

type socket struct {
	ws   *websocket.Conn
	dead chan struct{}

	mu      sync.Mutex
	next    int64
	waiting map[int64]chan reply
}

// call sends one frame and waits for its answer. sent is false when the call
// certainly did not reach the Worker, so that it may be tried by HTTP.
func (s *socket) call(ctx context.Context, method string, args any) (r reply, sent bool, err error) {
	s.mu.Lock()
	s.next++
	id := s.next
	ch := make(chan reply, 1)
	s.waiting[id] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.waiting, id)
		s.mu.Unlock()
	}()
	frame, err := json.Marshal(request{ID: &id, Method: method, Args: args})
	if err != nil {
		return reply{}, true, err
	}
	if len(frame) > maxFrame {
		return reply{}, false, nil
	}
	if err := s.ws.Write(ctx, websocket.MessageText, frame); err != nil {
		if ctx.Err() != nil {
			return reply{}, true, ctx.Err()
		}
		return reply{}, false, nil
	}
	select {
	case r := <-ch:
		return r, true, nil
	case <-s.dead:
		return reply{}, true, errDropped
	case <-ctx.Done():
		return reply{}, true, ctx.Err()
	}
}

// Serve keeps the socket up until ctx is done, redialling with a backoff that
// doubles after a connection that did not last and starts over after one that did.
// While it is down, calls go by HTTP and the wait for the next dial is spent in
// long polls of GET /runner/wait, which raise the wake the socket would have.
func (c *Client) Serve(ctx context.Context) {
	backoff := c.opt.MinBackoff
	var poll pollState
	for ctx.Err() == nil {
		start := time.Now()
		err := c.serveOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) >= 2*c.opt.PingEvery {
			backoff = c.opt.MinBackoff
		}
		c.log.Warn("the socket to the Worker is down", "err", err, "retry_in", backoff)
		c.waitDown(ctx, backoff, &poll)
		backoff = min(backoff*2, c.opt.MaxBackoff)
	}
}

// pollState spaces long polls: failing is how many times in a row a poll has failed, and
// next is the earliest the next may start.
type pollState struct {
	failing int
	next    time.Time
}

// waitDown spends d (at least one poll's time, when one is due) before the next dial. A poll that
// fails (an older Worker answers 404) backs off up to MaxBackoff, and one that answers at once
// is not repeated sooner than MinBackoff, so a broken endpoint is not hammered.
func (c *Client) waitDown(ctx context.Context, d time.Duration, p *pollState) {
	until := time.Now().Add(d)
	for ctx.Err() == nil {
		if !time.Now().Before(p.next) {
			start := time.Now()
			wake, err := c.longPoll(ctx)
			switch {
			case ctx.Err() != nil:
				return
			case err != nil:
				p.failing++
				p.next = time.Now().Add(min(c.opt.MinBackoff<<min(p.failing-1, 16), c.opt.MaxBackoff))
				c.log.Warn("long poll for a wake failed", "err", err, "retry_in", time.Until(p.next))
			default:
				p.failing = 0
				p.next = start.Add(c.opt.MinBackoff)
				if wake {
					c.notify()
				}
			}
		}
		if !time.Now().Before(until) {
			return
		}
		wait := time.Until(until)
		if time.Until(p.next) < wait {
			wait = time.Until(p.next)
		}
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-t.C:
		}
		t.Stop()
	}
}

// longPoll asks the Worker to hold the request until there may be work (at most 25 s).
func (c *Client) longPoll(ctx context.Context) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, c.opt.PollTimeout)
	defer cancel()
	data, status, err := c.do(ctx, http.MethodGet, "/runner/wait", "", nil, 1<<10)
	if err != nil {
		return false, err
	}
	if status != http.StatusOK {
		return false, statusError(status, data)
	}
	var m struct {
		Wake bool `json:"wake"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return false, fmt.Errorf("the Worker's answer is not JSON: %w", err)
	}
	return m.Wake, nil
}

func (c *Client) serveOnce(ctx context.Context) error {
	dialCtx, cancelDial := context.WithTimeout(ctx, c.opt.CallTimeout)
	ws, _, err := websocket.Dial(dialCtx, "ws"+strings.TrimPrefix(c.base, "http")+"/runner/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + c.token}},
	})
	cancelDial()
	if err != nil {
		return cleanErr(err)
	}
	ws.SetReadLimit(maxReply)
	s := &socket{ws: ws, dead: make(chan struct{}), waiting: map[int64]chan reply{}}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.mu.Lock()
	c.sock = s
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.sock = nil
		c.mu.Unlock()
		close(s.dead)
		ws.CloseNow()
	}()
	c.log.Info("the socket to the Worker is up")
	c.notify() // Claim once after every connect

	go func() {
		t := time.NewTicker(c.opt.PingEvery)
		defer t.Stop()
		for {
			if err := ws.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
				cancel()
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()

	for {
		readCtx, cancelRead := context.WithTimeout(ctx, c.opt.Silence)
		typ, data, err := ws.Read(readCtx)
		cancelRead()
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				return fmt.Errorf("nothing from the Worker for %s", c.opt.Silence)
			}
			return err
		}
		if typ != websocket.MessageText || string(data) == "pong" {
			continue
		}
		var m struct {
			reply
			ID     *int64 `json:"id"`
			Wake   bool   `json:"wake"`
			Source string `json:"source"`
		}
		if err := json.Unmarshal(data, &m); err != nil {
			continue
		}
		switch {
		case m.ID != nil:
			s.mu.Lock()
			ch := s.waiting[*m.ID]
			s.mu.Unlock()
			if ch != nil {
				ch <- m.reply
			}
		case m.Wake:
			c.notify()
		case m.Source != "":
			c.SetSource(m.Source)
		}
	}
}
