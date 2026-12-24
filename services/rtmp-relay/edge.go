package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync/atomic"
	"time"
)

// The edge's own answers about a session (apps/api-videos/src/lib/live/edge.ts).
var (
	errUnknownSession = errors.New("the live edge does not know this stream")
	errWrongKey       = errors.New("the live edge refused the stream key")
	errEnded          = errors.New("the stream has ended")
	errRejected       = errors.New("the live edge refused a file")
	errEdgeDown       = errors.New("the live edge did not answer")
)

// final: asking again cannot help.
func final(err error) bool {
	return errors.Is(err, errUnknownSession) || errors.Is(err, errWrongKey) || errors.Is(err, errEnded) || errors.Is(err, errRejected)
}

// Edge sends to the configured live edges, and to nothing else: the host comes from the configuration, redirects are
// not followed and proxies from the environment are not used.
type Edge struct {
	client *http.Client
	origin map[string]*url.URL
	sent   atomic.Int64
	errors atomic.Int64
}

func newEdge(c *Config) *Edge {
	return &Edge{
		origin: c.Edges,
		client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
				TLSHandshakeTimeout:   5 * time.Second,
				ResponseHeaderTimeout: 15 * time.Second,
				IdleConnTimeout:       60 * time.Second,
				MaxIdleConnsPerHost:   64,
				ForceAttemptHTTP2:     true,
			},
		},
	}
}

func (e *Edge) do(ctx context.Context, method string, to *url.URL, contentType string, body []byte) (int, error) {
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, to.String(), r)
	if err != nil {
		return 0, errEdgeDown
	}
	req.Header.Set("User-Agent", "aun-rtmp-relay/1")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := e.client.Do(req)
	if err != nil {
		e.errors.Add(1)
		// A url.Error prints the whole address, key included: keep only its cause
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return 0, fmt.Errorf("%w: %s", errEdgeDown, scrub(err.Error()))
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	e.sent.Add(int64(len(body)))
	return res.StatusCode, nil
}

func (e *Edge) url(in Ingest, file string) *url.URL {
	return e.origin[in.App].JoinPath("ingest", in.Session, in.key, file)
}

func (e *Edge) meaning(status int) error {
	switch {
	case status >= 200 && status < 300:
		return nil
	case status == http.StatusNotFound:
		return errUnknownSession
	case status == http.StatusForbidden:
		return errWrongKey
	case status == http.StatusGone:
		return errEnded
	case status == http.StatusBadRequest || status == http.StatusRequestEntityTooLarge || status == http.StatusMethodNotAllowed:
		return fmt.Errorf("%w (%d)", errRejected, status)
	}
	e.errors.Add(1)
	return fmt.Errorf("%w: HTTP %d", errEdgeDown, status)
}

// Check asks whether a stream may be sent now. The edge checks the session, its key and that it has not ended for
// every ingest request, and does nothing on DELETE (it keeps segments for the recording), so this changes nothing.
func (e *Edge) Check(ctx context.Context, in Ingest) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	status, err := e.do(ctx, http.MethodDelete, e.url(in, "check"), "", nil)
	if err != nil {
		return err
	}
	return e.meaning(status)
}

// Put sends one file.
func (e *Edge) Put(ctx context.Context, in Ingest, file, contentType string, body []byte) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, err := e.do(ctx, http.MethodPut, e.url(in, file), contentType, body)
	if err != nil {
		return err
	}
	return e.meaning(status)
}

// Reachable: every configured edge answers its clock.
func (e *Edge) Reachable(ctx context.Context) bool {
	ok := true
	for _, origin := range e.origin {
		c, cancel := context.WithTimeout(ctx, 5*time.Second)
		status, err := e.do(c, http.MethodGet, origin.JoinPath("time"), "", nil)
		cancel()
		ok = ok && err == nil && status == http.StatusOK
	}
	return ok
}
