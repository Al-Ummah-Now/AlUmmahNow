package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bluenviron/gortmplib"
	"github.com/bluenviron/gortmplib/pkg/amf0"
	rtmpcodecs "github.com/bluenviron/gortmplib/pkg/codecs"
	"github.com/bluenviron/gortmplib/pkg/message"
	"github.com/bluenviron/mediacommon/v2/pkg/codecs/mpeg4audio"
	"github.com/bluenviron/mediacommon/v2/pkg/formats/fmp4"
)

const (
	sessionA = "11111111-2222-4333-8444-555555555555"
	sessionB = "22222222-2222-4333-8444-555555555555"
	secret   = "1.AbCdEfGhIjKlMnOpQrStUvWxYz012345"
)

// 1280x720 High, from x264
var (
	testSPS  = []byte{0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x6c, 0x80, 0x00, 0x00, 0x03, 0x00, 0x80, 0x00, 0x00, 0x1e, 0x07, 0x8c, 0x18, 0xcb}
	otherSPS = []byte{0x67, 0x4d, 0x40, 0x1f, 0xec, 0xa0, 0x28, 0x02, 0xdd, 0x80, 0x88, 0x00, 0x00, 0x03, 0x00, 0x08, 0x00, 0x00, 0x03, 0x01, 0xe0, 0x78, 0xc1, 0x8c, 0xb0}
	high444  = []byte{0x67, 0xf4, 0x00, 0x0d, 0x91, 0x9b, 0x28, 0x28, 0x3f, 0x60, 0x22, 0x00, 0x00, 0x03, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x64, 0x1e, 0x28, 0x53, 0x2c}
	testPPS  = []byte{0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0}
)

// fakeEdge answers as the live edge does (apps/api-videos/src/lib/live/edge.ts). The real one runs in e2e/.
type fakeEdge struct {
	mu     sync.Mutex
	files  map[string][]byte
	order  []string
	status map[string]int // session → answer instead of 201
	down   int            // answer to everything, 0 = none
	paths  []string
	srv    *httptest.Server
}

func newFakeEdge(t *testing.T) *fakeEdge {
	e := &fakeEdge{files: map[string][]byte{}, status: map[string]int{}}
	e.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		e.mu.Lock()
		defer e.mu.Unlock()
		if r.URL.Path == "/time" {
			return
		}
		e.paths = append(e.paths, r.Method+" "+r.URL.Path)
		p := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/ingest/"), "/", 3)
		switch {
		case e.down != 0:
			w.WriteHeader(e.down)
		case len(p) != 3 || (p[0] != sessionA && p[0] != sessionB):
			w.WriteHeader(404)
		case p[1] != secret:
			w.WriteHeader(403)
		case e.status[p[0]] != 0:
			w.WriteHeader(e.status[p[0]])
		case r.Method == http.MethodDelete:
			w.WriteHeader(204)
		default:
			e.files[p[0]+"/"+p[2]] = body
			e.order = append(e.order, p[0]+"/"+p[2])
			w.WriteHeader(201)
		}
	}))
	t.Cleanup(e.srv.Close)
	return e
}

func (e *fakeEdge) set(session string, status int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.status[session] = status
}
func (e *fakeEdge) setDown(status int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.down = status
}
func (e *fakeEdge) file(name string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return string(e.files[name])
}

var segFile = regexp.MustCompile(`^([^/]+)/720/seg_(\d+)\.m4s$`)

func (e *fakeEdge) segments(session string) []int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []int64
	for _, f := range e.order {
		if m := segFile.FindStringSubmatch(f); m != nil && m[1] == session {
			n, _ := strconv.ParseInt(m[2], 10, 64)
			out = append(out, n)
		}
	}
	return out
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}
func (b *syncBuffer) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.b.String() }

type relay struct {
	plain, tls string
	log        *syncBuffer
	stop       func()
}

func startRelay(t *testing.T, edge *fakeEdge, over map[string]string) *relay {
	t.Helper()
	env := map[string]string{"RELAY_EDGES": "live=" + edge.srv.URL, "RELAY_ALLOW_HTTP_EDGE": "local-tests-only", "RELAY_PLAIN_ADDR": "127.0.0.1:0", "RELAY_START_DELAY_SEC": "0"}
	for k, v := range over {
		env[k] = v
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &relay{log: &syncBuffer{}}
	up, ended := make(chan struct{}), make(chan error, 1)
	go func() {
		// The plain handler, without the scrubbing one of main(): nothing may reach a log unscrubbed in the first place
		ended <- serve(ctx, func(k string) string { return env[k] }, slog.New(slog.NewTextHandler(r.log, nil)), func(tls, plain string) { r.tls, r.plain = tls, plain; close(up) })
	}()
	select {
	case <-up:
	case err := <-ended:
		t.Fatalf("relay did not start: %v", err)
	}
	var once sync.Once
	r.stop = func() { once.Do(func() { cancel(); <-ended }) }
	t.Cleanup(func() {
		r.stop()
		if strings.Contains(r.log.String(), secret) || strings.Contains(r.log.String(), secret[2:]) {
			t.Errorf("the log holds a stream key:\n%s", r.log)
		}
	})
	return r
}

// encoder is an RTMP client sending made-up pictures.
type encoder struct {
	c     *gortmplib.Client
	w     *gortmplib.Writer
	video *gortmplib.Track
	audio *gortmplib.Track
	at    time.Duration
	began time.Time
	rush  bool // send without waiting, as a file sent without `-re`
}

func address(scheme, host, app, key string) *url.URL {
	return &url.URL{Scheme: scheme, Host: host, Path: "/" + app, Fragment: key}
}

func dial(r *relay, app, key string, tracks ...*gortmplib.Track) (*encoder, error) {
	c := &gortmplib.Client{URL: address("rtmp", r.plain, app, key), Publish: true}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.Initialize(ctx); err != nil {
		return nil, err
	}
	e := &encoder{c: c, w: &gortmplib.Writer{Conn: c, Tracks: tracks}}
	for _, t := range tracks {
		if t.Codec.IsVideo() {
			e.video = t
		} else {
			e.audio = t
		}
	}
	if err := e.w.Initialize(); err != nil {
		c.Close()
		return nil, err
	}
	return e, nil
}

func h264Track(sps []byte) *gortmplib.Track {
	return &gortmplib.Track{Codec: &rtmpcodecs.H264{SPS: sps, PPS: testPPS}}
}
func aacTrack() *gortmplib.Track {
	return &gortmplib.Track{Codec: &rtmpcodecs.MPEG4Audio{Config: &mpeg4audio.AudioSpecificConfig{Type: mpeg4audio.ObjectTypeAACLC, SampleRate: 48000, ChannelConfig: 2, ChannelCount: 2}}}
}

// send streams d of video at 25 pictures a second with a key frame every gop pictures, as fast as an encoder does.
func (e *encoder) send(d time.Duration, gop, size int) error {
	for end := e.at + d; e.at < end; e.at += 40 * time.Millisecond {
		if e.began.IsZero() {
			e.began = time.Now()
		}
		if ahead := e.at - time.Since(e.began); ahead > 0 && !e.rush {
			time.Sleep(ahead)
		}
		n := int(e.at / (40 * time.Millisecond))
		if e.video != nil {
			nal := make([]byte, size)
			nal[0] = 0x41
			if n%gop == 0 {
				nal[0] = 0x65
			}
			_ = e.c.NetConn().SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := e.w.WriteH264(e.video, e.at, e.at, [][]byte{nal}); err != nil {
				return err
			}
		}
		if e.audio != nil {
			for i := range 2 {
				if err := e.w.WriteMPEG4Audio(e.audio, e.at+time.Duration(i)*21*time.Millisecond, []byte{0x21, 0x10, 0x04}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func goodKey(session string) string { return session + "." + secret }

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("never happened: %s", what)
}

// sendUntilCut keeps sending until the relay hangs up.
func (e *encoder) sendUntilCut(t *testing.T, gop, size int) {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); {
		if e.send(200*time.Millisecond, gop, size) != nil {
			return
		}
	}
	t.Fatal("the relay kept the connection")
}

func TestStreamReachesTheEdge(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS), aacTrack())
	if err != nil {
		t.Fatal(err)
	}
	if err := e.send(7*time.Second, 50, 2000); err != nil {
		t.Fatal(err)
	}
	e.c.Close()
	until(t, "all segments", func() bool { return len(edge.segments(sessionA)) == 4 })
	segs := edge.segments(sessionA)
	for i := range segs {
		if segs[i] != segs[0]+int64(i) {
			t.Fatalf("numbers skip without a reason: %v", segs)
		}
	}
	until(t, "the last playlist", func() bool { return strings.Contains(edge.file(sessionA+"/720/index.m3u8"), segmentName(segs[3])) })
	list := edge.file(sessionA + "/720/index.m3u8")
	for _, want := range []string{"#EXT-X-TARGETDURATION:2\n", fmt.Sprintf("#EXT-X-MEDIA-SEQUENCE:%d\n", segs[0]), "#EXTINF:2.000,\n", initName(segs[0]), "#EXT-X-PROGRAM-DATE-TIME:"} {
		if !strings.Contains(list, want) {
			t.Errorf("playlist lacks %q:\n%s", want, list)
		}
	}
	if strings.Contains(list, "#EXT-X-DISCONTINUITY\n") {
		t.Errorf("a discontinuity in one connection:\n%s", list)
	}
	if m := edge.file(sessionA + "/master.m3u8"); !strings.Contains(m, `RESOLUTION=1280x720,FRAME-RATE=30.000,CODECS="avc1.64001f,mp4a.40.2"`) {
		t.Errorf("master: %s", m)
	}
	// Every file is there before the playlist that names it
	edge.mu.Lock()
	order := edge.order
	edge.mu.Unlock()
	if slices.Index(order, sessionA+"/720/"+initName(segs[0])) != 0 || slices.Index(order, sessionA+"/720/index.m3u8") < slices.Index(order, sessionA+"/master.m3u8") {
		t.Errorf("order: %v", order)
	}
	var parts fmp4.Parts
	if err := parts.Unmarshal([]byte(edge.file(sessionA + "/720/" + segmentName(segs[1])))); err != nil || len(parts) != 1 || len(parts[0].Tracks) != 2 {
		t.Fatalf("segment: %v %v", err, parts)
	}
	if v := parts[0].Tracks[0]; v.BaseTime != 2*videoScale || len(v.Samples) != 50 || v.Samples[0].IsNonSyncSample || !v.Samples[1].IsNonSyncSample {
		t.Errorf("video track: base %d, %d samples", v.BaseTime, len(v.Samples))
	}
}

func TestRefusals(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	edge.set(sessionB, 410)
	for name, c := range map[string]struct{ app, key, reason string }{
		"wrong key":       {"live", sessionA + ".1.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "refused the stream key"},
		"unknown session": {"live", "99999999-2222-4333-8444-555555555555." + secret, "does not know"},
		"ended":           {"live", goodKey(sessionB), "has ended"},
		"unknown app":     {"other", goodKey(sessionA), "expected form"},
		"no key":          {"live", "", "expected form"},
	} {
		began := time.Now()
		if _, err := dial(r, c.app, c.key, h264Track(testSPS)); err == nil {
			t.Errorf("%s: accepted", name)
		}
		if took := time.Since(began); took > 2*time.Second {
			t.Errorf("%s: took %s", name, took)
		}
		// The encoder is told before the log is
		until(t, name+" in the log", func() bool { return strings.Contains(r.log.String(), c.reason) })
	}
	if n := len(edge.segments(sessionA)); n != 0 {
		t.Errorf("%d segments stored", n)
	}
}

func TestHostileNamesNeverReachTheEdge(t *testing.T) {
	t.Parallel()
	known := func(a string) bool { return a == "live" }
	ok := "/live/" + goodKey(sessionA)
	if in, err := parseIngest(ok, known); err != nil || in.Session != sessionA || in.key != secret {
		t.Fatalf("%v %v", in, err)
	}
	for _, p := range []string{
		"", "/", "/live", "/live/", "/live/../" + goodKey(sessionA), ok + "/x", ok + "\n", ok + " ", ok + ";id", ok + "$(id)", ok + "%00",
		"/live/" + strings.ToUpper(sessionA[:0]) + "ABCDEFAB-2222-4333-8444-555555555555." + secret,
		"/live/" + sessionA + ".0." + secret[2:], "/live/" + sessionA + "..", "/live/" + sessionA + ".1." + strings.Repeat("a", 33),
		"/live/" + sessionA + ".1./../../admin", "//evil.example/" + goodKey(sessionA), "/live@evil.example/" + goodKey(sessionA),
		"/live/" + goodKey(sessionA) + "?x=1", "/LIVE/" + goodKey(sessionA), "/live/" + strings.Repeat("9", 1<<16),
	} {
		if in, err := parseIngest(p, known); err == nil {
			t.Errorf("%.80q accepted as %v", p, in)
		}
	}
	for _, s := range []string{fmt.Sprint(Ingest{"live", sessionA, secret}), fmt.Sprintf("%+v", Ingest{"live", sessionA, secret}), fmt.Sprintf("%#v", Ingest{"live", sessionA, secret}), scrub("PUT https://e/ingest/" + sessionA + "/" + secret + "/x: EOF")} {
		if strings.Contains(s, secret[2:]) {
			t.Errorf("key shown: %s", s)
		}
	}
}

func FuzzParseIngest(f *testing.F) {
	f.Add("/live/" + goodKey(sessionA))
	f.Add("/live/../x")
	shape := regexp.MustCompile(`^/ingest/[0-9a-f-]{36}/[0-9]+\.[A-Za-z0-9_-]{32}/check$`)
	cfg, err := loadConfig(func(k string) string {
		return map[string]string{"RELAY_EDGES": "live=https://edge.example", "RELAY_PLAIN_ADDR": ":0"}[k]
	})
	if err != nil {
		f.Fatal(err)
	}
	e := newEdge(cfg)
	f.Fuzz(func(t *testing.T, p string) {
		in, err := parseIngest(p, func(a string) bool { return a == "live" })
		if err != nil {
			return
		}
		if u := e.url(in, "check"); u.Host != "edge.example" || u.Scheme != "https" || !shape.MatchString(u.Path) || u.RawQuery != "" {
			t.Fatalf("%q → %s", p, u)
		}
	})
}

func TestReconnectSkipsANumberAndKeepsThePlaylist(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	for i, sps := range [][]byte{testSPS, otherSPS} {
		e, err := dial(r, "live", goodKey(sessionA), h264Track(sps), aacTrack())
		if err != nil {
			t.Fatal(err)
		}
		if err := e.send(5*time.Second, 50, 2000); err != nil {
			t.Fatal(err)
		}
		e.c.Close()
		until(t, "segments", func() bool { return len(edge.segments(sessionA)) == 3*(i+1) })
	}
	segs := edge.segments(sessionA)
	if segs[3] < segs[2]+2 {
		t.Fatalf("no number skipped: %v", segs)
	}
	until(t, "the last playlist", func() bool { return strings.Contains(edge.file(sessionA+"/720/index.m3u8"), segmentName(segs[5])) })
	list := edge.file(sessionA + "/720/index.m3u8")
	if n := strings.Count(list, "#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\""+initName(segs[3])+"\""); n != 1 {
		t.Errorf("the new connection's settings are not marked:\n%s", list)
	}
	if edge.file(sessionA+"/720/"+initName(segs[0])) == edge.file(sessionA+"/720/"+initName(segs[3])) {
		t.Error("both connections share an init segment though the settings differ")
	}
}

func TestPlaylistCounters(t *testing.T) {
	t.Parallel()
	p := &playlist{}
	for _, seq := range []int64{100, 101, 200, 201, 202, 203, 204, 205, 206} {
		p.add(entry{seq: seq, uri: segmentName(seq), init: initName(100), duration: 2 * time.Second})
		if seq == 203 && (p.first != 100 || p.discontinuities != 100 || !p.entries[2].gap) {
			t.Fatalf("full window: %+v", p)
		}
		// 101 and 200 are neighbours for a player: the count rises by one a segment, never by the skipped numbers
		if seq == 205 && (p.first != 102 || p.discontinuities != 101 || p.entries[0].gap) {
			t.Fatalf("the restart left the window: %+v", p)
		}
	}
	if p.first != 103 || p.discontinuities != 101 || len(p.entries) != windowSize {
		t.Fatalf("%+v", p)
	}
	p.add(entry{seq: 207, duration: 8300 * time.Millisecond})
	p.add(entry{seq: 208, duration: time.Second})
	if p.target != 9 {
		t.Errorf("target %d: it must cover the longest segment and never fall", p.target)
	}
}

func TestEndedFromStudioDisconnectsTheEncoder(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	bad, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	good, err := dial(r, "live", goodKey(sessionB), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	goodDone := make(chan error, 1)
	go func() { goodDone <- good.send(9*time.Second, 50, 2000) }()
	if err := bad.send(4500*time.Millisecond, 50, 2000); err != nil {
		t.Fatal(err)
	}
	edge.set(sessionA, 410)
	bad.sendUntilCut(t, 50, 2000)
	if _, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS)); err == nil {
		t.Error("an ended stream was taken again")
	}
	if !strings.Contains(r.log.String(), "the stream has ended") {
		t.Errorf("log: %s", r.log)
	}
	if err := <-goodDone; err != nil {
		t.Errorf("the other stream was hurt: %v", err)
	}
	until(t, "the other stream's segments", func() bool { return len(edge.segments(sessionB)) >= 4 })
}

func TestSecondEncoder(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	first, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	sent := make(chan error, 1)
	go func() { sent <- first.send(6*time.Second, 50, 2000) }()
	if _, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS)); err == nil {
		t.Error("two encoders at once")
	}
	if err := <-sent; err != nil {
		t.Fatalf("the first encoder lost its place: %v", err)
	}
	// The first goes silent without closing, as a lost network does
	time.Sleep(silentAfter + 1500*time.Millisecond)
	second, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatalf("a dead connection kept the stream: %v", err)
	}
	second.c.Close()
}

func TestEdgeAwayForAWhile(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, map[string]string{"RELAY_QUEUE_SEC": "4"})
	e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	step := func(d time.Duration) {
		t.Helper()
		if err := e.send(d, 50, 2000); err != nil {
			t.Fatal(err)
		}
	}
	step(5 * time.Second)
	until(t, "a first segment", func() bool { return len(edge.segments(sessionA)) >= 1 })
	edge.setDown(503)
	step(11 * time.Second)
	edge.setDown(0)
	step(5 * time.Second)
	e.c.Close()
	until(t, "the end of the stream", func() bool {
		s := edge.segments(sessionA)
		return len(s) > 0 && strings.Contains(edge.file(sessionA+"/720/index.m3u8"), segmentName(s[len(s)-1])) && s[len(s)-1]-s[0] >= 10
	})
	segs := edge.segments(sessionA)
	skips := 0
	for i := 1; i < len(segs); i++ {
		if segs[i] <= segs[i-1] {
			t.Fatalf("numbers go back: %v", segs)
		}
		if segs[i] != segs[i-1]+1 {
			skips++
		}
	}
	if skips != 1 {
		t.Errorf("lost video must leave one hole: %v", segs)
	}
}

func TestEdgeAwayTooLong(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, map[string]string{"RELAY_EDGE_GIVE_UP_SEC": "2"})
	e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	edge.setDown(500)
	e.sendUntilCut(t, 50, 2000)
	if _, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS)); err == nil {
		t.Error("a stream was taken while the edge is away")
	}
}

func TestEncoderSettings(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, map[string]string{"RELAY_MAX_PER_IP": "100"})
	for name, c := range map[string]struct {
		tracks []*gortmplib.Track
		reason string
	}{
		"sound only":  {[]*gortmplib.Track{aacTrack()}, errNoVideo.Error()},
		"4:4:4 video": {[]*gortmplib.Track{h264Track(high444)}, errVideoCodec.Error()},
	} {
		e, err := dial(r, "live", goodKey(sessionA), c.tracks...)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		e.sendUntilCut(t, 50, 500)
		until(t, name+" is explained", func() bool { return strings.Contains(r.log.String(), c.reason) })
	}
	if n := len(edge.segments(sessionA)); n != 0 {
		t.Errorf("%d segments of a stream nobody can play", n)
	}
}

func TestCodecsRefused(t *testing.T) {
	t.Parallel()
	audio := func(change func(*mpeg4audio.AudioSpecificConfig)) *gortmplib.Track {
		a := aacTrack()
		change(a.Codec.(*rtmpcodecs.MPEG4Audio).Config)
		return a
	}
	v := h264Track(testSPS)
	for name, c := range map[string]struct {
		tracks []*gortmplib.Track
		want   error
	}{
		"video and sound": {[]*gortmplib.Track{v, aacTrack()}, nil},
		"no sound":        {[]*gortmplib.Track{v}, nil},
		"nothing":         {nil, errNoVideo},
		"H.265":           {[]*gortmplib.Track{{Codec: &rtmpcodecs.H265{}}}, errVideoCodec},
		"AV1":             {[]*gortmplib.Track{{Codec: &rtmpcodecs.AV1{}}}, errVideoCodec},
		"broken SPS":      {[]*gortmplib.Track{h264Track([]byte{0x67, 1})}, errVideoCodec},
		"Opus":            {[]*gortmplib.Track{v, {Codec: &rtmpcodecs.Opus{}}}, errAudioCodec},
		"MP3":             {[]*gortmplib.Track{v, {Codec: &rtmpcodecs.MPEG1Audio{}}}, errAudioCodec},
		"HE-AAC":          {[]*gortmplib.Track{v, audio(func(a *mpeg4audio.AudioSpecificConfig) { a.ExtensionType = mpeg4audio.ObjectTypeSBR })}, errAudioCodec},
		"two videos":      {[]*gortmplib.Track{v, h264Track(testSPS)}, errManyTracks},
		"two sounds":      {[]*gortmplib.Track{v, aacTrack(), aacTrack()}, errManyTracks},
	} {
		if _, err := newMuxer(c.tracks, time.Now(), nil); err != c.want {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
}

// pictures feeds a muxer directly, at 25 a second.
func pictures(m *Muxer, from, n, gop int) error {
	for i := from; i < from+n; i++ {
		nal := []byte{0x41, 1}
		if i%gop == 0 {
			nal[0] = 0x65
		}
		at := time.Duration(i) * 40 * time.Millisecond
		if err := m.Video(at, at, [][]byte{nal}); err != nil {
			return err
		}
		if m.audio != nil {
			_ = m.Audio(at, []byte{1})
			_ = m.Audio(at+21*time.Millisecond, []byte{1})
		}
	}
	return nil
}

func TestSegmentLengths(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		gop  int
		want time.Duration
		err  error
	}{
		"half a second": {12, 1920 * time.Millisecond, nil},
		"2 s":           {50, 2 * time.Second, nil},
		"OBS automatic": {250, 10 * time.Second, nil},
		"far too long":  {400, 0, errKeyframes},
	} {
		var got []time.Duration
		m, err := newMuxer([]*gortmplib.Track{h264Track(testSPS)}, time.Now(), func(s Segment) error { got = append(got, s.duration); return nil })
		if err != nil {
			t.Fatal(err)
		}
		if err := pictures(m, 0, 801, c.gop); err != c.err {
			t.Errorf("%s: %v, want %v", name, err, c.err)
		}
		for _, d := range got {
			if d != c.want {
				t.Errorf("%s: a segment of %s, want %s", name, d, c.want)
			}
		}
	}
}

func TestBrokenClocks(t *testing.T) {
	t.Parallel()
	fresh := func() *Muxer {
		m, _ := newMuxer([]*gortmplib.Track{h264Track(testSPS), aacTrack()}, time.Now(), func(Segment) error { return nil })
		if err := pictures(m, 0, 60, 50); err != nil {
			t.Fatal(err)
		}
		return m
	}
	nal := [][]byte{{0x41, 1}}
	at := func(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }
	for name, c := range map[string]struct {
		pts, dts time.Duration
		want     error
	}{
		"same time again":  {at(2.36), at(2.36), nil},
		"a little back":    {at(2.0), at(2.0), nil},
		"far back":         {at(0), at(0), errClock},
		"far ahead":        {at(60), at(60), errClock},
		"shown before":     {at(2), at(2.4), errClock},
		"shown much later": {at(40), at(2.4), errClock},
	} {
		if err := fresh().Video(c.pts, c.dts, nal); err != c.want {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
	if err := fresh().Audio(at(60), []byte{1}); err != errClock {
		t.Errorf("sound far ahead: %v", err)
	}
	if err := fresh().Video(at(2.4), at(2.4), [][]byte{otherSPS, {0x65, 1}}); err != errNewSettings {
		t.Errorf("new settings on air: %v", err)
	}
	// A hole in the sound is kept, so what follows stays with its picture
	m := fresh()
	before := m.audioNext
	if err := m.Audio(at(4), []byte{1}); err != nil || m.audioNext < 4*48000 || before >= 3*48000 {
		t.Errorf("hole: %v, %d → %d", err, before, m.audioNext)
	}
}

func TestLimits(t *testing.T) {
	t.Parallel()
	t.Run("bitrate", func(t *testing.T) {
		t.Parallel()
		edge := newFakeEdge(t)
		r := startRelay(t, edge, map[string]string{"RELAY_MAX_KBPS": "500"})
		e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
		if err != nil {
			t.Fatal(err)
		}
		e.sendUntilCut(t, 50, 10_000) // 2 Mbit/s
		until(t, "the reason", func() bool { return strings.Contains(r.log.String(), errTooFast.Error()) })
	})
	t.Run("duration", func(t *testing.T) {
		t.Parallel()
		r := startRelay(t, newFakeEdge(t), map[string]string{"RELAY_MAX_DURATION_SEC": "3"})
		e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
		if err != nil {
			t.Fatal(err)
		}
		e.sendUntilCut(t, 50, 500)
		until(t, "the reason", func() bool { return strings.Contains(r.log.String(), errTooLong.Error()) })
	})
	t.Run("silence and no picture", func(t *testing.T) {
		t.Parallel()
		edge := newFakeEdge(t)
		r := startRelay(t, edge, map[string]string{"RELAY_IDLE_SEC": "1"})
		e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS), aacTrack())
		if err != nil {
			t.Fatal(err)
		}
		if err := e.send(3*time.Second, 50, 500); err != nil {
			t.Fatal(err)
		}
		e.video = nil
		for e.send(200*time.Millisecond, 50, 0) == nil {
			time.Sleep(200 * time.Millisecond)
			if e.at > 30*time.Second {
				t.Fatal("sound alone kept the stream")
			}
		}
		until(t, "the reason", func() bool { return strings.Contains(r.log.String(), errNoPicture.Error()) })
		if e, err = dial(r, "live", goodKey(sessionB), h264Track(testSPS)); err != nil {
			t.Fatal(err)
		}
		if err := e.send(3*time.Second, 50, 500); err != nil {
			t.Fatal(err)
		}
		until(t, "silence ends it", func() bool { return strings.Contains(r.log.String(), errSilent.Error()) })
	})
	t.Run("streams", func(t *testing.T) {
		t.Parallel()
		r := startRelay(t, newFakeEdge(t), map[string]string{"RELAY_MAX_STREAMS": "1"})
		if _, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS)); err != nil {
			t.Fatal(err)
		}
		if _, err := dial(r, "live", goodKey(sessionB), h264Track(testSPS)); err == nil {
			t.Error("over the limit")
		}
	})
	t.Run("connections from one address", func(t *testing.T) {
		t.Parallel()
		r := startRelay(t, newFakeEdge(t), map[string]string{"RELAY_MAX_PER_IP": "2", "RELAY_HANDSHAKE_SEC": "2"})
		cut := func(c net.Conn) bool {
			_ = c.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
			_, err := c.Read(make([]byte, 1))
			return err != nil && !isTimeout(err)
		}
		var idle []net.Conn
		for range 3 {
			c, err := net.Dial("tcp", r.plain)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			idle = append(idle, c)
			time.Sleep(50 * time.Millisecond)
		}
		if !cut(idle[2]) || cut(idle[0]) {
			t.Error("the third connection should be cut, the first kept")
		}
		// A connection that says nothing does not hold its place
		until(t, "idle connections end", func() bool { return cut(idle[0]) && cut(idle[1]) })
	})
	t.Run("guessing", func(t *testing.T) {
		t.Parallel()
		edge := newFakeEdge(t)
		r := startRelay(t, edge, map[string]string{"RELAY_MAX_FAILURES": "3"})
		for range 6 {
			_, _ = dial(r, "live", sessionA+".1."+strings.Repeat("x", 32), h264Track(testSPS))
		}
		edge.mu.Lock()
		asked := len(edge.paths)
		edge.mu.Unlock()
		if asked != 3 {
			t.Errorf("the edge was asked %d times, want 3", asked)
		}
	})
	t.Run("chatter before the key", func(t *testing.T) {
		t.Parallel()
		r := startRelay(t, newFakeEdge(t), nil)
		c, err := net.Dial("tcp", r.plain)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		// Version, handshake, then one 10 MB message
		_, _ = c.Write(append([]byte{3}, make([]byte, 1536*2)...))
		junk := make([]byte, 64<<10)
		for i := range junk {
			junk[i] = 0xff
		}
		_ = c.SetWriteDeadline(time.Now().Add(5 * time.Second))
		for range 200 {
			if _, err := c.Write(junk); err != nil {
				if isTimeout(err) {
					t.Fatal("still open")
				}
				return
			}
		}
		t.Fatal("took 12 MB from a stranger")
	})
}

func TestAFileSentTooFastIsSlowedDown(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	e.rush = true
	began := time.Now()
	if err := e.send(12*time.Second, 50, 40_000); err != nil {
		t.Fatal(err)
	}
	until(t, "every segment", func() bool { return len(edge.segments(sessionA)) >= 5 })
	// 10 s of video in no less than 8 s: segment numbers must not overtake the clock
	if took := time.Since(began); took < 7500*time.Millisecond {
		t.Errorf("took %s", took)
	}
}

func TestRestartedRelay(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	first := startRelay(t, edge, nil)
	e, err := dial(first, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.send(5*time.Second, 50, 500); err != nil {
		t.Fatal(err)
	}
	first.stop()
	before := edge.segments(sessionA)
	if len(before) < 2 {
		t.Fatalf("a shutdown lost what was sent: %v", before)
	}
	// Forgets everything, as a new process does
	second := startRelay(t, edge, map[string]string{"RELAY_START_DELAY_SEC": "3"})
	if e, err = dial(second, "live", goodKey(sessionA), h264Track(testSPS)); err != nil {
		t.Fatal(err)
	}
	if err := e.send(3*time.Second, 50, 500); err != nil {
		t.Fatal(err)
	}
	until(t, "the stream goes on", func() bool { return len(edge.segments(sessionA)) > len(before) })
	if after := edge.segments(sessionA)[len(before)]; after < before[len(before)-1]+2 {
		t.Errorf("number %d after %v", after, before)
	}
}

func testCertificate(t *testing.T) (certFile, keyFile string, pool *x509.CertPool) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := x509.MarshalPKCS8PrivateKey(key)
	dir := t.TempDir()
	certFile, keyFile = filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	c := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	_ = os.WriteFile(certFile, c, 0o600)
	_ = os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k}), 0o600)
	pool = x509.NewCertPool()
	pool.AppendCertsFromPEM(c)
	return certFile, keyFile, pool
}

func TestTLSPort(t *testing.T) {
	t.Parallel()
	cert, key, pool := testCertificate(t)
	edge := newFakeEdge(t)
	r := startRelay(t, edge, map[string]string{"RELAY_PLAIN_ADDR": "", "RELAY_TLS_ADDR": "127.0.0.1:0", "RELAY_CERT_FILE": cert, "RELAY_KEY_FILE": key})
	_, port, _ := net.SplitHostPort(r.tls)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}, ForceAttemptHTTP2: true}, Timeout: 5 * time.Second}
	res, err := client.Get("https://localhost:" + port + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || !strings.Contains(string(body), `"ok":true`) {
		t.Errorf("health: %d %s", res.StatusCode, body)
	}
	if res, err = client.Get("https://localhost:" + port + "/"); err != nil || res.StatusCode != 404 {
		t.Errorf("anything else: %v %v", res, err)
	}
	c := &gortmplib.Client{URL: address("rtmps", "localhost:"+port, "live", goodKey(sessionA)), Publish: true, TLSConfig: &tls.Config{RootCAs: pool}}
	if err := c.Initialize(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	v := h264Track(testSPS)
	e := &encoder{c: c, w: &gortmplib.Writer{Conn: c, Tracks: []*gortmplib.Track{v}}, video: v}
	if err := e.w.Initialize(); err != nil {
		t.Fatal(err)
	}
	if err := e.send(5*time.Second, 50, 500); err != nil {
		t.Fatal(err)
	}
	until(t, "segments over RTMPS", func() bool { return len(edge.segments(sessionA)) >= 1 })
	// No certificate may be asked for any other name (autocert), and old TLS is refused
	if _, err := tls.Dial("tcp", r.tls, &tls.Config{MaxVersion: tls.VersionTLS11, InsecureSkipVerify: true}); err == nil {
		t.Error("TLS 1.1 taken")
	}
}

func TestConfig(t *testing.T) {
	t.Parallel()
	base := map[string]string{"RELAY_EDGES": "live=https://edge.example,qa=https://qa.example", "RELAY_TLS_ADDR": ":8443", "RELAY_TLS_HOST": "rtmp.example", "RELAY_CERT_DIR": "/certs"}
	with := func(k, v string) func(string) string {
		return func(n string) string {
			if n == k {
				return v
			}
			return base[n]
		}
	}
	c, err := loadConfig(with("", ""))
	if err != nil || len(c.Edges) != 2 || c.PlainAddr != "" {
		t.Fatalf("%+v %v", c, err)
	}
	for k, v := range map[string]string{"RELAY_EDGES": "live=http://edge.example", "RELAY_TLS_HOST": "", "RELAY_MAX_STREAMS": "many", "RELAY_CERT_FILE": "only"} {
		if _, err := loadConfig(with(k, v)); err == nil {
			t.Errorf("%s=%s accepted", k, v)
		}
	}
	for _, v := range []string{"", "live", "live=https://user:pass@edge.example", "live=https://edge.example/path", "../x=https://edge.example", "live=https://"} {
		if _, err := loadConfig(with("RELAY_EDGES", v)); err == nil {
			t.Errorf("RELAY_EDGES=%q accepted", v)
		}
	}
}

// Segments wait in memory while the edge is away, so one must not hold much more than its size.
func TestSegmentsHoldNoSpareMemory(t *testing.T) {
	var got []Segment
	m, err := newMuxer([]*gortmplib.Track{h264Track(testSPS)}, time.Now(), func(s Segment) error { got = append(got, s); return nil })
	if err != nil {
		t.Fatal(err)
	}
	for i := range 101 {
		nal := make([]byte, 30_000)
		nal[0] = 0x41
		if i%50 == 0 {
			nal[0] = 0x65
		}
		at := time.Duration(i) * 40 * time.Millisecond
		if err := m.Video(at, at, [][]byte{nal}); err != nil {
			t.Fatal(err)
		}
	}
	if len(got) != 2 {
		t.Fatalf("%d segments", len(got))
	}
	for _, s := range got {
		if spare := cap(s.data) - len(s.data); spare > 16<<10 {
			t.Errorf("%d bytes hold %d spare", len(s.data), spare)
		}
	}
}

// ffmpeg and OBS send FCUnpublish, then deleteStream: a relay that hangs up after the first makes a normal end look like
// a failure.
func TestEncoderHangsUpFirst(t *testing.T) {
	t.Parallel()
	edge := newFakeEdge(t)
	r := startRelay(t, edge, nil)
	e, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	defer e.c.Close()
	// Without sound the first seconds go to finding out that there is none
	if err := e.send(4*time.Second, 50, 500); err != nil {
		t.Fatal(err)
	}
	say := func(name string) {
		if err := e.c.Write(&message.CommandAMF0{ChunkStreamID: 3, Name: name, CommandID: 5, Arguments: amf0.Data{nil, "x"}}); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	say("FCUnpublish")
	until(t, "the end in the log", func() bool { return strings.Contains(r.log.String(), "the encoder stopped") })
	// The stream is free at once, also for the same creator starting again
	again, err := dial(r, "live", goodKey(sessionA), h264Track(testSPS))
	if err != nil {
		t.Fatal(err)
	}
	defer again.c.Close()
	_ = e.c.NetConn().SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := io.Copy(io.Discard, e.c.NetConn()); !isTimeout(err) {
		t.Fatalf("the relay hung up first: %v", err)
	}
	say("deleteStream")
	// One that never hangs up does not stay
	_ = e.c.NetConn().SetReadDeadline(time.Now().Add(4 * time.Second))
	if _, err := io.Copy(io.Discard, e.c.NetConn()); isTimeout(err) {
		t.Fatal("the relay keeps the connection of an encoder that stopped")
	}
}
