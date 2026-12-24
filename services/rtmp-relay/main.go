// The RTMP relay for self-hosted live streams: encoder → RTMPS → this → HTTPS PUT of HLS segments → the live edge.
// It re-encodes nothing, stores nothing but its certificate, and holds no platform secrets. See README.md.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

// version is set when the image is built.
var version = "dev"

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		// Last line of defence: no text that looks like a stream key is ever printed
		if a.Value.Kind() == slog.KindString {
			a.Value = slog.StringValue(scrub(a.Value.String()))
		}
		return a
	}}))
	if len(os.Args) == 2 && os.Args[1] == "status" {
		os.Exit(printStatus())
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	if err := serve(ctx, os.Getenv, log, nil); err != nil {
		log.Error("relay stopped", "error", err.Error())
		os.Exit(1)
	}
}

// serve runs the relay until ctx ends. ready is told the addresses it listens on (tests).
func serve(ctx context.Context, env func(string) string, log *slog.Logger, ready func(tls, plain string)) error {
	cfg, err := loadConfig(env)
	if err != nil {
		return err
	}
	// The uploads outlive ctx: what encoders sent before a shutdown still goes out
	work, stopWork := context.WithCancel(context.Background())
	defer stopWork()
	edge := newEdge(cfg)
	hub := newHub(work, cfg, edge, log)
	s := newServer(cfg, edge, hub, log, nil)
	var renew func()
	if s.tls, renew, err = s.certificates(); err != nil {
		return err
	}

	select {
	case <-time.After(cfg.StartDelay):
	case <-ctx.Done():
		return nil
	}
	var open []net.Listener
	addr := map[bool]string{}
	defer func() {
		for _, l := range open {
			l.Close()
		}
	}()
	for _, l := range []struct {
		addr   string
		secure bool
	}{{cfg.TLSAddr, true}, {cfg.PlainAddr, false}} {
		if l.addr == "" {
			continue
		}
		ln, err := net.Listen("tcp", l.addr)
		if err != nil {
			return err
		}
		open = append(open, ln)
		addr[l.secure] = ln.Addr().String()
		go func() { _ = s.Serve(ln, l.secure) }()
	}
	go s.watchEdge(work)
	if renew != nil {
		go every(work, time.Hour, renew)
	}
	if cfg.StatusAddr != "" {
		ln, err := net.Listen("tcp", cfg.StatusAddr)
		if err != nil {
			return err
		}
		open = append(open, ln)
		go func() {
			_ = (&http.Server{Handler: http.HandlerFunc(s.status), ReadTimeout: 5 * time.Second}).Serve(ln)
		}()
	}
	log.Info("relay ready", "version", version, "tls", addr[true], "plain", addr[false], "streams", cfg.MaxStreams)
	if ready != nil {
		ready(addr[true], addr[false])
	}
	<-ctx.Done()

	for _, l := range open {
		l.Close()
	}
	s.Stop()
	drain, done := context.WithTimeout(context.Background(), 10*time.Second)
	defer done()
	hub.Drain(drain)
	log.Info("relay ended")
	return nil
}

// certificates returns the TLS settings and, for automatic certificates, what gets the certificate before the first
// encoder needs it and notes when it ends.
func (s *Server) certificates() (*tls.Config, func(), error) {
	c := &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1", acme.ALPNProto}}
	if s.cfg.TLSAddr == "" {
		return nil, nil, nil
	}
	if s.cfg.CertFile != "" {
		pair, err := tls.LoadX509KeyPair(s.cfg.CertFile, s.cfg.KeyFile)
		if err != nil {
			return nil, nil, err
		}
		c.Certificates = []tls.Certificate{pair}
		return c, nil, nil
	}
	m := &autocert.Manager{Prompt: autocert.AcceptTOS, HostPolicy: autocert.HostWhitelist(s.cfg.TLSHost), Cache: autocert.DirCache(s.cfg.CertDir)}
	c.GetCertificate = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		// Some encoders name no server
		if hello.ServerName == "" {
			hello.ServerName = s.cfg.TLSHost
		}
		return m.GetCertificate(hello)
	}
	return c, func() {
		cert, err := m.GetCertificate(&tls.ClientHelloInfo{
			ServerName:       s.cfg.TLSHost,
			CipherSuites:     []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256},
			SupportedCurves:  []tls.CurveID{tls.CurveP256},
			SignatureSchemes: []tls.SignatureScheme{tls.ECDSAWithP256AndSHA256},
		})
		if err != nil {
			s.log.Error("no certificate", "error", err.Error())
		} else if cert.Leaf != nil {
			s.certEnds.Store(cert.Leaf.NotAfter.Unix())
		}
	}, nil
}

func every(ctx context.Context, d time.Duration, do func()) {
	for {
		do()
		select {
		case <-ctx.Done():
			return
		case <-time.After(d):
		}
	}
}

// status: counters for the operator, on loopback only.
func (s *Server) status(w http.ResponseWriter, _ *http.Request) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	s.mu.Lock()
	conns := s.total
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"version": version, "streams": s.hub.Live(), "connections": conns, "refused": s.refused.Load(), "segments": s.hub.segments.Load(), "segmentsDropped": s.hub.dropped.Load(),
		"bufferedBytes": s.hub.buffered.Load(), "receivedBytes": s.received.Load(), "sentBytes": s.edge.sent.Load(), "edgeErrors": s.edge.errors.Load(), "edgeOk": s.edgeOK.Load(),
		"heapBytes": mem.HeapAlloc, "certificateEnds": s.certEnds.Load(),
	})
}

// printStatus is `rtmp-relay status`, run inside the container (which has no shell or curl). It fails when the relay
// does not answer, so it is the container's health check too.
func printStatus() int {
	c := http.Client{Timeout: 5 * time.Second}
	res, err := c.Get("http://" + os.Getenv("RELAY_STATUS_ADDR") + "/")
	if err != nil {
		return 1
	}
	defer res.Body.Close()
	var out map[string]any
	if json.NewDecoder(res.Body).Decode(&out) != nil {
		return 1
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil && !errors.Is(err, os.ErrClosed) {
		return 1
	}
	return 0
}
