package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bluenviron/gortmplib"
	rtmpcodecs "github.com/bluenviron/gortmplib/pkg/codecs"
	"github.com/bluenviron/gortmplib/pkg/liberrors"
	"golang.org/x/crypto/acme"
)

var (
	errSilent    = errors.New("nothing came from the encoder")
	errNoPicture = errors.New("no picture came from the encoder")
	errStopped   = errors.New("the encoder stopped")
	errTooFast   = errors.New("the bitrate is over the limit")
	errTooLong   = errors.New("the longest connection time is over")
	errChatter   = errors.New("too much data before the stream began")
	errNotLive   = errors.New("the relay only takes streams, it does not play them")
	errStopping  = errors.New("the relay is restarting")
	errHandshake = errors.New("the RTMP handshake did not finish")
)

const (
	// An honest encoder needs about 4 KB to name its stream. Nothing more is read, or held in memory, before the key is
	// known to be good.
	bytesBeforeKey = 64 << 10
	// The library keeps what it reads in the first two seconds of video while it looks for the tracks.
	bytesBeforeTracks = 16 << 20
	// How far a sender may run ahead of real time (a file sent without `-re`); above that it is slowed down.
	aheadMax   = 2 * time.Second
	rateWindow = 10 * time.Second
	// How long an address's failed attempts count
	failureWindow = 5 * time.Minute
)

// Server takes encoder connections.
type Server struct {
	cfg  *Config
	edge *Edge
	hub  *Hub
	log  *slog.Logger
	tls  *tls.Config

	mu       sync.Mutex
	total    int
	perNet   map[netip.Prefix]int
	failures map[netip.Prefix][]time.Time
	conns    map[net.Conn]context.CancelCauseFunc

	refused  atomic.Int64
	received atomic.Int64
	edgeOK   atomic.Bool
	certEnds atomic.Int64
}

func newServer(cfg *Config, edge *Edge, hub *Hub, log *slog.Logger, tc *tls.Config) *Server {
	s := &Server{cfg: cfg, edge: edge, hub: hub, log: log, tls: tc, perNet: map[netip.Prefix]int{}, failures: map[netip.Prefix][]time.Time{}, conns: map[net.Conn]context.CancelCauseFunc{}}
	s.edgeOK.Store(true)
	return s
}

// network groups an address the way providers hand them out: one IPv4 address, or an IPv6 /64.
func network(a net.Addr) netip.Prefix {
	ap, err := netip.ParseAddrPort(a.String())
	if err != nil {
		return netip.Prefix{}
	}
	ip := ap.Addr().Unmap()
	bits := 32
	if ip.Is6() {
		bits = 64
	}
	p, _ := ip.WithZone("").Prefix(bits)
	return p
}

// logNet is an address with its last part removed: enough to see abuse, not to follow a person.
func logNet(p netip.Prefix) string {
	if !p.IsValid() {
		return ""
	}
	bits := 24
	if p.Addr().Is6() {
		bits = 48
	}
	short, _ := p.Addr().Prefix(bits)
	return short.String()
}

// admit counts a connection in, or refuses it before anything is read.
func (s *Server) admit(n netip.Prefix, c net.Conn, stop context.CancelCauseFunc) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	recent := s.failures[n][:0]
	for _, t := range s.failures[n] {
		if time.Since(t) < failureWindow {
			recent = append(recent, t)
		}
	}
	if len(recent) == 0 {
		delete(s.failures, n)
	} else {
		s.failures[n] = recent
	}
	if s.total >= s.cfg.MaxConns || s.perNet[n] >= s.cfg.MaxPerIP || len(recent) >= s.cfg.MaxFailures {
		return false
	}
	s.total++
	s.perNet[n]++
	s.conns[c] = stop
	return true
}

func (s *Server) leave(n netip.Prefix, c net.Conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.total--
	delete(s.conns, c)
	if s.perNet[n]--; s.perNet[n] <= 0 {
		delete(s.perNet, n)
	}
}

func (s *Server) failedFrom(n netip.Prefix) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Bounded: under a flood from many addresses the oldest knowledge goes
	if len(s.failures) > 10_000 {
		s.failures = map[netip.Prefix][]time.Time{}
	}
	if len(s.failures[n]) < s.cfg.MaxFailures {
		s.failures[n] = append(s.failures[n], time.Now())
	}
}

// Serve accepts until the listener closes.
func (s *Server) Serve(l net.Listener, secure bool) error {
	for {
		c, err := l.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			// Out of file descriptors, or the peer went before it was accepted: neither may end the relay
			s.log.Warn("accept failed", "error", err.Error())
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go s.handle(c, secure)
	}
}

func (s *Server) handle(c net.Conn, secure bool) {
	defer c.Close()
	n := network(c.RemoteAddr())
	ctx, stop := context.WithCancelCause(s.hub.ctx)
	defer stop(nil)
	if !s.admit(n, c, stop) {
		s.refused.Add(1)
		return
	}
	defer s.leave(n, c)
	// One bad stream ends alone
	defer func() {
		if p := recover(); p != nil {
			s.log.Error("connection crashed", "from", logNet(n), "error", scrub(fmt.Sprint(p)))
		}
	}()
	// Whatever ends the context ends every read and write on the connection
	defer context.AfterFunc(ctx, func() { c.Close() })()

	handshake := time.AfterFunc(s.cfg.Handshake, func() { stop(errHandshake) })
	defer handshake.Stop()

	var in io.ReadWriter = c
	if secure {
		t := tls.Server(c, s.tls)
		if err := t.HandshakeContext(ctx); err != nil {
			return
		}
		if t.ConnectionState().NegotiatedProtocol == acme.ALPNProto {
			return // the certificate authority's check: the handshake was the answer
		}
		in = t
	}
	r := bufio.NewReaderSize(in, 4096)
	first, err := r.Peek(1)
	if err != nil {
		return
	}
	switch {
	case first[0] == 3: // RTMP version
		s.rtmp(ctx, stop, handshake, n, &wire{conn: c, r: r, w: in, idle: s.cfg.Idle, left: bytesBeforeKey, total: &s.received})
	case first[0] == 'G' && secure:
		s.health(r, in)
	}
}

// wire is the encoder's byte stream: it counts, limits and times what comes in.
type wire struct {
	conn  net.Conn
	r     io.Reader
	w     io.Writer
	idle  time.Duration
	left  int64 // bytes still allowed; negative: no limit
	owner *owner
	total *atomic.Int64

	maxRate int64 // bytes per second; 0 before the stream is on air
	window  time.Time
	inside  int64
}

func (w *wire) Read(p []byte) (int, error) {
	if w.left == 0 {
		return 0, errChatter
	}
	if w.left > 0 && int64(len(p)) > w.left {
		p = p[:w.left]
	}
	_ = w.conn.SetReadDeadline(time.Now().Add(w.idle))
	n, err := w.r.Read(p)
	if w.left > 0 {
		w.left -= int64(n)
	}
	w.total.Add(int64(n))
	if w.owner != nil && n > 0 {
		w.owner.touch()
	}
	if w.maxRate > 0 {
		if since := time.Since(w.window); since >= rateWindow {
			w.window, w.inside = time.Now(), 0
		}
		if w.inside += int64(n); w.inside > w.maxRate*int64(rateWindow/time.Second)*5/4 {
			return n, errTooFast
		}
	}
	if err != nil && errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
		return n, errSilent
	}
	return n, err
}

// goodbye lets an encoder that has stopped hang up first. It says so in more than one message, and one that meets a
// closed connection halfway reports an error to its user.
func (w *wire) goodbye() {
	_ = w.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.Copy(io.Discard, io.LimitReader(w.r, 64<<10))
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func (w *wire) Write(p []byte) (int, error) {
	_ = w.conn.SetWriteDeadline(time.Now().Add(w.idle))
	return w.w.Write(p)
}

// refuse answers the publish command with an error, which encoders show as a wrong server or stream key.
func (s *Server) refuse(sc *gortmplib.ServerConn, n netip.Prefix, session string, err error) {
	s.refused.Add(1)
	_ = sc.RejectAction()
	s.log.Info("refused", "from", logNet(n), "session", session, "reason", scrub(err.Error()))
}

func (s *Server) rtmp(ctx context.Context, stop context.CancelCauseFunc, handshake *time.Timer, n netip.Prefix, w *wire) {
	sc := &gortmplib.ServerConn{RW: w}
	if sc.Initialize() != nil || sc.AcceptConn() != nil {
		s.refused.Add(1)
		s.failedFrom(n)
		return
	}
	if !sc.Publish {
		s.failedFrom(n)
		s.refuse(sc, n, "", errNotLive)
		return
	}
	in, err := parseIngest(sc.URL.Path, func(app string) bool { return s.cfg.Edges[app] != nil })
	if err != nil {
		s.failedFrom(n)
		s.refuse(sc, n, "", err)
		return
	}
	if err := s.edge.Check(ctx, in); err != nil {
		if final(err) {
			s.failedFrom(n)
		}
		s.refuse(sc, n, in.Session, err)
		return
	}
	o := newOwner(stop)
	session, err := s.hub.Claim(ctx, in, o)
	if err != nil {
		s.refuse(sc, n, in.Session, err)
		return
	}
	stopped := false
	defer func() {
		if stopped {
			w.goodbye()
		}
	}()
	defer s.hub.Release(session, o)
	handshake.Stop()

	w.owner, w.left = o, bytesBeforeTracks
	began := time.Now()
	limit := time.AfterFunc(s.cfg.MaxDuration, func() { stop(errTooLong) })
	defer limit.Stop()
	session.log.Info("encoder connected", "from", logNet(n), "tls", w.w != io.Writer(w.conn))
	err = s.publish(ctx, stop, sc, w, session)
	if cause := context.Cause(ctx); cause != nil {
		err = cause
	}
	stopped = errors.Is(err, errStopped)
	session.log.Info("encoder gone", "after", time.Since(began).Round(time.Second).String(), "reason", scrub(err.Error()))
}

// publish carries one connection's video until it ends, and returns why.
func (s *Server) publish(ctx context.Context, stop context.CancelCauseFunc, sc *gortmplib.ServerConn, w *wire, session *Session) error {
	// A picture must keep coming, also while sound or other messages do
	patience := s.cfg.Idle + 2*time.Second
	picture := time.AfterFunc(patience, func() { stop(errNoPicture) })
	defer picture.Stop()

	reader := &gortmplib.Reader{Conn: sc}
	began := time.Now()
	if err := reader.Initialize(); err != nil {
		return err
	}
	var current *run
	m, err := newMuxer(reader.Tracks(), began, func(seg Segment) error { return session.add(current, seg) })
	if err != nil {
		return err
	}
	if current, err = session.begin(m); err != nil {
		return err
	}
	w.left, w.maxRate, w.window = -1, int64(s.cfg.MaxKbps)*125, time.Now()

	var failed error
	keep := func(err error) {
		if failed == nil {
			failed = err
		}
	}
	for _, t := range reader.Tracks() {
		switch t.Codec.(type) {
		case *rtmpcodecs.H264:
			reader.OnDataH264(t, func(pts, dts time.Duration, au [][]byte) {
				picture.Reset(patience)
				keep(m.Video(pts, dts, au))
			})
		case *rtmpcodecs.MPEG4Audio:
			reader.OnDataMPEG4Audio(t, func(pts time.Duration, au []byte) { keep(m.Audio(pts, au)) })
		}
	}
	for failed == nil {
		if err := reader.Read(); err != nil {
			// What came before the end is part of the stream
			keep(errors.Join(m.Close()))
			var unpublished liberrors.ErrReaderUnpublished
			if errors.As(err, &unpublished) {
				err = errStopped
			}
			return err
		}
		// Not faster than real time: segment numbers follow the clock (session.go)
		for ahead := m.Elapsed() - time.Since(began); ahead > aheadMax && ctx.Err() == nil; ahead = m.Elapsed() - time.Since(began) {
			w.owner.touch()
			picture.Reset(patience)
			select {
			case <-time.After(min(ahead-aheadMax, time.Second)):
			case <-ctx.Done():
			}
		}
	}
	return failed
}

// health answers `GET /healthz` over HTTPS on the RTMPS port, for the platform's own check (api-videos, lib/live/relay.ts).
// It says that it works, never for whom.
func (s *Server) health(r *bufio.Reader, w io.Writer) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		return
	}
	if string(line[:min(len(line), 13)]) != "GET /healthz " {
		_, _ = io.WriteString(w, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
		return
	}
	// The rest of the request, at most
	for read := 0; read < 16<<10; {
		h, err := r.ReadSlice('\n')
		if err != nil || len(h) <= 2 {
			break
		}
		read += len(h)
	}
	problems := []string{}
	if !s.edgeOK.Load() {
		problems = append(problems, "edge_unreachable")
	}
	if ends := s.certEnds.Load(); ends != 0 && time.Until(time.Unix(ends, 0)) < 7*24*time.Hour {
		problems = append(problems, "certificate_not_renewed")
	}
	if s.hub.Live() >= s.cfg.MaxStreams {
		problems = append(problems, "full")
	}
	body, _ := json.Marshal(map[string]any{"ok": len(problems) == 0, "problems": problems, "version": version})
	status := "200 OK"
	if len(problems) > 0 {
		status = "503 Service Unavailable"
	}
	_, _ = fmt.Fprintf(w, "HTTP/1.1 %s\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", status, len(body), body)
}

// watchEdge keeps the answer to "can the relay reach the edge" for health.
func (s *Server) watchEdge(ctx context.Context) {
	for {
		ok := s.edge.Reachable(ctx)
		if ctx.Err() != nil {
			return
		}
		if s.edgeOK.Swap(ok) != ok {
			s.log.Warn("edge reachable", "ok", ok)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Minute):
		}
	}
}

// Stop disconnects every encoder (they reconnect to the next relay by themselves).
func (s *Server) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, stop := range s.conns {
		stop(errStopping)
	}
}
