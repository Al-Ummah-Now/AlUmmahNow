package main

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Config is read once from the environment. There are no secrets in it: the stream key an encoder sends is checked by
// the live edge, never here.
type Config struct {
	// Edges: RTMP application name → the one live edge origin its streams go to. An encoder picks a name from this
	// fixed list and can never supply an address.
	Edges map[string]*url.URL
	// TLSAddr serves RTMPS, the ACME challenge and /healthz on one port. Empty: no TLS listener.
	TLSAddr string
	// TLSHost: the certificate is obtained and renewed for this name (Let's Encrypt).
	TLSHost string
	// CertDir keeps the certificate between restarts.
	CertDir string
	// CertFile and KeyFile replace automatic certificates (tests).
	CertFile, KeyFile string
	// PlainAddr serves unencrypted RTMP. Empty (the default): not offered, the key would cross the internet in clear.
	PlainAddr string
	// StatusAddr serves counters for the operator; loopback inside the container only.
	StatusAddr string

	MaxStreams  int
	MaxConns    int
	MaxPerIP    int
	MaxFailures int
	MaxKbps     int
	MaxDuration time.Duration
	// Idle: no bytes, or no picture, for this long ends the connection.
	Idle time.Duration
	// Handshake: TLS, RTMP handshake, commands and the key check together.
	Handshake time.Duration
	// Queue: how much unsent video waits while the edge does not answer.
	Queue time.Duration
	// EdgeGiveUp: the encoder is disconnected when the edge has taken nothing for this long.
	EdgeGiveUp time.Duration
	// MaxBuffered: unsent bytes over all streams.
	MaxBuffered int64
	// StartDelay before listening, so segment numbers after a restart are always above those before it (session.go).
	StartDelay time.Duration
}

var appName = regexp.MustCompile(`^[a-z0-9]{1,16}$`)

func loadConfig(get func(string) string) (*Config, error) {
	c := &Config{
		Edges:      map[string]*url.URL{},
		TLSAddr:    get("RELAY_TLS_ADDR"),
		TLSHost:    get("RELAY_TLS_HOST"),
		CertDir:    get("RELAY_CERT_DIR"),
		CertFile:   get("RELAY_CERT_FILE"),
		KeyFile:    get("RELAY_KEY_FILE"),
		PlainAddr:  get("RELAY_PLAIN_ADDR"),
		StatusAddr: get("RELAY_STATUS_ADDR"),
	}
	insecure := get("RELAY_ALLOW_HTTP_EDGE") == "local-tests-only"
	for _, pair := range strings.Fields(strings.ReplaceAll(get("RELAY_EDGES"), ",", " ")) {
		name, origin, ok := strings.Cut(pair, "=")
		u, err := url.Parse(origin)
		if !ok || !appName.MatchString(name) || err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || strings.Trim(u.Path, "/") != "" {
			return nil, fmt.Errorf("RELAY_EDGES: %q is not name=https://host", pair)
		}
		if u.Scheme != "https" && !(insecure && u.Scheme == "http") {
			return nil, fmt.Errorf("RELAY_EDGES: %q must be https", pair)
		}
		c.Edges[name] = &url.URL{Scheme: u.Scheme, Host: u.Host, Path: "/"}
	}
	if len(c.Edges) == 0 {
		return nil, errors.New("RELAY_EDGES is empty")
	}
	if c.TLSAddr == "" && c.PlainAddr == "" {
		return nil, errors.New("set RELAY_TLS_ADDR (or RELAY_PLAIN_ADDR)")
	}
	if c.TLSAddr != "" && c.CertFile == "" && (c.TLSHost == "" || c.CertDir == "") {
		return nil, errors.New("RELAY_TLS_ADDR needs RELAY_TLS_HOST and RELAY_CERT_DIR")
	}
	if (c.CertFile == "") != (c.KeyFile == "") {
		return nil, errors.New("RELAY_CERT_FILE and RELAY_KEY_FILE go together")
	}

	var bad error
	num := func(name string, def, min, max int) int {
		s := get(name)
		if s == "" {
			return def
		}
		n, err := strconv.Atoi(s)
		if err != nil || n < min || n > max {
			bad = errors.Join(bad, fmt.Errorf("%s must be %d to %d", name, min, max))
			return def
		}
		return n
	}
	secs := func(name string, def, min, max int) time.Duration {
		return time.Duration(num(name, def, min, max)) * time.Second
	}
	c.MaxStreams = num("RELAY_MAX_STREAMS", 25, 1, 1000)
	c.MaxConns = num("RELAY_MAX_CONNS", 200, 1, 10000)
	c.MaxPerIP = num("RELAY_MAX_PER_IP", 8, 1, 1000)
	c.MaxFailures = num("RELAY_MAX_FAILURES", 20, 1, 100000)
	c.MaxKbps = num("RELAY_MAX_KBPS", 12000, 100, 50000)
	c.MaxDuration = secs("RELAY_MAX_DURATION_SEC", 12*3600, 1, 7*24*3600)
	c.Idle = secs("RELAY_IDLE_SEC", 10, 1, 60)
	c.Handshake = secs("RELAY_HANDSHAKE_SEC", 10, 1, 60)
	c.Queue = secs("RELAY_QUEUE_SEC", 30, 4, 120)
	c.EdgeGiveUp = secs("RELAY_EDGE_GIVE_UP_SEC", 60, 1, 600)
	c.MaxBuffered = int64(num("RELAY_MAX_BUFFERED_MB", 288, 32, 65536)) << 20
	c.StartDelay = secs("RELAY_START_DELAY_SEC", 3, 0, 30)
	return c, bad
}
