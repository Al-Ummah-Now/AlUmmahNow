package main

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

var (
	errBusy     = errors.New("another encoder is already sending this stream")
	errReplaced = errors.New("the encoder connected again")
	errFull     = errors.New("the relay is carrying as many streams as it may")
)

const (
	// A connection silent for this long has lost its encoder: the next one with the key takes its place at once.
	silentAfter = 3 * time.Second
	// A session is remembered this long after its last encoder, so a reconnect continues its playlist.
	rememberFor = 30 * time.Minute
)

// run is one encoder connection's part of a session: its own init segment and clock.
type run struct {
	initName string
	init     []byte
	master   func(peak int) string
	// Set by the sender alone
	announced bool
}

type item struct {
	entry
	run  *run
	data []byte
}

// Session is one live stream. Its queue and playlist outlive the encoder's connection, so a reconnect goes on where the
// last one stopped.
//
// Segment numbers are the Unix time in seconds when an encoder connects, then one more for each segment of about two
// seconds. The recording (apps/api-videos/src/lib/live/finalize.ts) sorts by them and starts a new part wherever they
// skip, so every connection must begin above the last number and skip at least one. In one process `last` does that.
// After a relay restart the clock does: segments use at most half of the seconds that pass (server.go paces a faster
// encoder), and the relay waits 3 s before it listens.
type Session struct {
	in      Ingest
	edge    *Edge
	hub     *Hub
	log     *slog.Logger
	wake    chan struct{}
	stopped chan struct{}

	mu       sync.Mutex
	owner    *owner
	queue    []*item
	queued   time.Duration
	bytes    int64
	last     int64
	failed   error
	failing  time.Time
	lastUsed time.Time
	list     playlist
}

// owner is the connection that may add to a session.
type owner struct {
	lastByte atomic.Int64
	stop     context.CancelCauseFunc
	gone     chan struct{}
}

func (o *owner) touch()       { o.lastByte.Store(time.Now().UnixNano()) }
func (o *owner) silent() bool { return time.Since(time.Unix(0, o.lastByte.Load())) > silentAfter }
func newOwner(stop context.CancelCauseFunc) *owner {
	o := &owner{stop: stop, gone: make(chan struct{})}
	o.touch()
	return o
}

// Hub holds the sessions on this relay.
type Hub struct {
	cfg      *Config
	edge     *Edge
	log      *slog.Logger
	ctx      context.Context
	buffered atomic.Int64
	dropped  atomic.Int64
	segments atomic.Int64

	mu       sync.Mutex
	sessions map[string]*Session
	live     int
}

func newHub(ctx context.Context, cfg *Config, edge *Edge, log *slog.Logger) *Hub {
	h := &Hub{cfg: cfg, edge: edge, log: log, ctx: ctx, sessions: map[string]*Session{}}
	go h.forget()
	return h
}

func (h *Hub) forget() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-t.C:
		}
		h.mu.Lock()
		for id, s := range h.sessions {
			s.mu.Lock()
			if s.owner == nil && len(s.queue) == 0 && time.Since(s.lastUsed) > rememberFor {
				close(s.stopped)
				delete(h.sessions, id)
			}
			s.mu.Unlock()
		}
		h.mu.Unlock()
	}
}

// Live is how many encoders are on air.
func (h *Hub) Live() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.live
}

// Claim makes o the session's encoder. The first encoder keeps the stream: a second one with the same key is refused
// while the first still sends, and takes over once it has gone silent. The key was checked by the edge just before.
func (h *Hub) Claim(ctx context.Context, in Ingest, o *owner) (*Session, error) {
	for {
		h.mu.Lock()
		s := h.sessions[in.String()]
		if s == nil {
			s = &Session{in: in, edge: h.edge, hub: h, log: h.log.With("app", in.App, "session", in.Session), wake: make(chan struct{}, 1), stopped: make(chan struct{})}
			h.sessions[in.String()] = s
			go s.send()
		}
		s.mu.Lock()
		old := s.owner
		if old == nil {
			if h.live >= h.cfg.MaxStreams {
				s.mu.Unlock()
				h.mu.Unlock()
				return nil, errFull
			}
			h.live++
			// A replaced key (a new version in Studio) counts from now on; an earlier refusal does not
			s.in, s.owner, s.failed, s.failing = in, o, nil, time.Time{}
			s.mu.Unlock()
			h.mu.Unlock()
			return s, nil
		}
		s.mu.Unlock()
		h.mu.Unlock()
		if !old.silent() {
			return nil, errBusy
		}
		old.stop(errReplaced)
		select {
		case <-old.gone:
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		}
	}
}

// Release ends o's hold. What it queued is still sent.
func (h *Hub) Release(s *Session, o *owner) {
	h.mu.Lock()
	s.mu.Lock()
	if s.owner == o {
		s.owner = nil
		h.live--
	}
	s.lastUsed = time.Now()
	s.mu.Unlock()
	h.mu.Unlock()
	close(o.gone)
}

// begin starts a run: the first number of a new encoder connection.
func (s *Session) begin(m *Muxer) (*run, error) {
	init, err := m.Init()
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// last+1 is left out, which marks the restart; `last` then holds the number before the next segment
	s.last = max(time.Now().Unix(), s.last+2) - 1
	return &run{initName: initName(s.last + 1), init: init, master: m.Master}, nil
}

// add queues a finished segment. When the edge does not take them, the oldest go: their numbers stay unused, which is
// how the recording and the players learn of the hole.
func (s *Session) add(r *run, seg Segment) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil {
		return s.failed
	}
	s.last++
	s.push(&item{entry: entry{seq: s.last, uri: segmentName(s.last), init: r.initName, duration: seg.duration, at: seg.at}, run: r, data: seg.data})
	for len(s.queue) > 1 && (s.queued > s.hub.cfg.Queue || s.hub.buffered.Load() > s.hub.cfg.MaxBuffered) {
		s.pop(s.queue[0])
		s.hub.dropped.Add(1)
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
	return nil
}

func (s *Session) push(it *item) {
	s.queue = append(s.queue, it)
	s.queued += it.duration
	s.hub.buffered.Add(int64(len(it.data)))
}

// pop removes it if it is still first.
func (s *Session) pop(it *item) bool {
	if len(s.queue) == 0 || s.queue[0] != it {
		return false
	}
	s.queue[0] = nil
	s.queue = s.queue[1:]
	s.queued -= it.duration
	s.hub.buffered.Add(-int64(len(it.data)))
	return true
}

func (s *Session) head() *item {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.queue) == 0 {
		return nil
	}
	return s.queue[0]
}

func (s *Session) idle() bool { return s.head() == nil }

// send uploads the queue, one file at a time and in order, for as long as the session is remembered.
func (s *Session) send() {
	for {
		it := s.head()
		if it == nil {
			select {
			case <-s.wake:
				continue
			case <-s.stopped:
				return
			case <-s.hub.ctx.Done():
				return
			}
		}
		if err := s.upload(it); err != nil {
			s.fail(err)
		}
	}
}

// upload stores one segment and then lists it. A failure that may pass is tried again until the segment is dropped.
func (s *Session) upload(it *item) error {
	s.mu.Lock()
	in := s.in
	s.mu.Unlock()
	type file struct {
		name, kind string
		body       []byte
	}
	var files []file
	if !it.run.announced {
		files = append(files, file{rendition + "/" + it.init, "video/mp4", it.run.init})
	}
	files = append(files, file{rendition + "/" + it.uri, "video/mp4", it.data})
	if !it.run.announced {
		// The highest rate a player should expect, from the first segment and some room
		peak := int(float64(len(it.data)*8)/max(it.duration.Seconds(), 0.5)*1.3) + 100_000
		files = append(files, file{"master.m3u8", "application/vnd.apple.mpegurl", []byte(it.run.master(peak))})
	}
	for _, f := range files {
		if kept, err := s.put(in, it, f.name, f.kind, f.body); err != nil || !kept {
			return err
		}
	}
	it.run.announced = true
	next := s.list
	next.entries = append([]entry(nil), s.list.entries...)
	next.add(it.entry)
	if kept, err := s.put(in, it, rendition+"/index.m3u8", "application/vnd.apple.mpegurl", []byte(next.String())); err != nil || !kept {
		return err
	}
	s.list = next
	s.hub.segments.Add(1)
	s.mu.Lock()
	s.pop(it)
	s.mu.Unlock()
	return nil
}

// put sends one file; false when its segment was dropped meanwhile.
func (s *Session) put(in Ingest, it *item, name, kind string, body []byte) (bool, error) {
	wait := 250 * time.Millisecond
	for {
		if s.head() != it {
			return false, nil
		}
		err := s.edge.Put(s.hub.ctx, in, name, kind, body)
		if err == nil {
			s.mu.Lock()
			if !s.failing.IsZero() {
				s.log.Info("edge answers again", "after", time.Since(s.failing).Round(time.Second).String())
			}
			s.failing = time.Time{}
			s.mu.Unlock()
			return true, nil
		}
		if final(err) {
			return false, err
		}
		s.mu.Lock()
		if s.failing.IsZero() {
			s.failing = time.Now()
			s.log.Warn("edge failing, video waits", "error", err.Error())
		}
		o, gaveUp := s.owner, time.Since(s.failing) > s.hub.cfg.EdgeGiveUp
		s.mu.Unlock()
		if gaveUp {
			if o == nil {
				return false, err
			}
			// Better a visible failure in the encoder than a picture nobody receives
			o.stop(errEdgeDown)
		}
		select {
		case <-time.After(wait):
		case <-s.hub.ctx.Done():
			return false, s.hub.ctx.Err()
		}
		wait = min(wait*2, 2*time.Second)
	}
}

// fail drops what is queued and disconnects the encoder: the edge will take nothing more.
func (s *Session) fail(err error) {
	s.mu.Lock()
	s.failed = err
	for len(s.queue) > 0 {
		s.pop(s.queue[0])
	}
	o := s.owner
	s.mu.Unlock()
	if o != nil {
		o.stop(err)
	}
}

// Drain waits until every queue is empty or ctx ends (shutdown).
func (h *Hub) Drain(ctx context.Context) {
	for {
		h.mu.Lock()
		busy := h.live > 0
		for _, s := range h.sessions {
			busy = busy || !s.idle()
		}
		h.mu.Unlock()
		if !busy {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}
}
