package main

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
)

// Ingest is where one encoder connection wants to send: a known application name, a session id and its key.
type Ingest struct {
	App     string
	Session string
	key     string
}

// String never shows the key, whatever prints an Ingest.
func (i Ingest) String() string   { return i.App + "/" + i.Session }
func (i Ingest) GoString() string { return i.String() }

// The stream key in OBS is `<session id>.<key version>.<signature>`: the session's id and its key as the live edge
// knows them (apps/api-videos/src/lib/live/providers.ts, selfHostedKey).
var (
	streamKeyShape = regexp.MustCompile(`^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{0,8}\.[A-Za-z0-9_-]{32})$`)
	secretShape    = regexp.MustCompile(`[0-9]{1,9}\.[A-Za-z0-9_-]{32}`)
)

var errBadKey = errors.New("the server or stream key is not in the expected form")

// parseIngest takes the path of the URL the encoder publishes to: exactly `/<app>/<stream key>`. Everything else is
// refused here, before any lookup, so nothing an encoder sends reaches a path or an address unchecked.
func parseIngest(path string, known func(app string) bool) (Ingest, error) {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) != 2 || !known(parts[0]) {
		return Ingest{}, errBadKey
	}
	m := streamKeyShape.FindStringSubmatch(parts[1])
	if m == nil {
		return Ingest{}, errBadKey
	}
	return Ingest{App: parts[0], Session: m[1], key: m[2]}, nil
}

// scrub takes stream keys out of text from elsewhere (library and network errors name the URL they failed on).
func scrub(s string) string {
	s = secretShape.ReplaceAllString(s, "[key]")
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return s
}

func segmentName(seq int64) string { return "seg_" + strconv.FormatInt(seq, 10) + ".m4s" }

// initName carries the number of the first segment it belongs to, so the recording can tell which segments need it
// after the encoder came back with other settings (finalize.ts, initsFor).
func initName(first int64) string { return "init_" + strconv.FormatInt(first, 10) + ".mp4" }
