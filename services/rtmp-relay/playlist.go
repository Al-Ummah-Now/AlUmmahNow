package main

import (
	"fmt"
	"math"
	"strings"
	"time"
)

const (
	// One quality, under the name the Studio apps use for theirs.
	rendition = "720"
	// Segments a live playlist lists, as the other encoders do.
	windowSize = 6
)

// entry is one stored segment in the live playlist.
type entry struct {
	seq      int64
	uri      string
	init     string
	duration time.Duration
	at       time.Time
	// gap: the numbers skip before this segment (a new encoder connection, or video lost while the edge was away)
	gap bool
}

// playlist is a session's live media playlist, kept over reconnects.
type playlist struct {
	entries []entry
	// EXT-X-DISCONTINUITY-SEQUENCE: grows as marked segments leave the list. It starts at the first segment's number, so
	// after a relay restart (which forgets this list) players still see a higher one.
	discontinuities int64
	// EXT-X-MEDIA-SEQUENCE: one more for every segment that leaves, whatever numbers the files carry, because players
	// count from it. It starts at the first segment's number for the same reason.
	first  int64
	target int
}

func (p *playlist) add(e entry) {
	if len(p.entries) == 0 {
		p.discontinuities, p.first = e.seq, e.seq
	} else if e.seq != p.entries[len(p.entries)-1].seq+1 {
		e.gap = true
	}
	p.entries = append(p.entries, e)
	if len(p.entries) > windowSize {
		p.first++
		// A mark on the first listed segment has left the list with the one before it
		p.entries = append([]entry(nil), p.entries[1:]...)
		if p.entries[0].gap {
			p.discontinuities++
			p.entries[0].gap = false
		}
	}
	p.target = max(p.target, int(math.Ceil(e.duration.Seconds())))
}

func (p *playlist) String() string {
	var b strings.Builder
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n", p.target, p.first)
	fmt.Fprintf(&b, "#EXT-X-DISCONTINUITY-SEQUENCE:%d\n#EXT-X-INDEPENDENT-SEGMENTS\n", p.discontinuities)
	last := ""
	for _, e := range p.entries {
		if e.gap {
			b.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		if e.init != last {
			fmt.Fprintf(&b, "#EXT-X-MAP:URI=%q\n", e.init)
			last = e.init
		}
		fmt.Fprintf(&b, "#EXT-X-PROGRAM-DATE-TIME:%s\n#EXTINF:%.3f,\n%s\n", e.at.UTC().Format("2006-01-02T15:04:05.000Z"), e.duration.Seconds(), e.uri)
	}
	return b.String()
}
