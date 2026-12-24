package main

import (
	"errors"
	"fmt"
	"time"

	"github.com/bluenviron/gortmplib"
	rtmpcodecs "github.com/bluenviron/gortmplib/pkg/codecs"
	"github.com/bluenviron/mediacommon/v2/pkg/codecs/h264"
	"github.com/bluenviron/mediacommon/v2/pkg/codecs/mpeg4audio"
	"github.com/bluenviron/mediacommon/v2/pkg/formats/fmp4"
	"github.com/bluenviron/mediacommon/v2/pkg/formats/fmp4/seekablebuffer"
	"github.com/bluenviron/mediacommon/v2/pkg/formats/mp4/codecs"
)

const (
	videoScale = 90000
	aacFrame   = 1024
	// A segment ends at the first key frame after 2 s. RTMP times are whole milliseconds, so a 2 s key frame interval can
	// measure a little less.
	segmentMin = 1900 * time.Millisecond
	// The longest key frame interval taken: 250 frames (what x264 does by itself) at 24 frames a second, and some.
	segmentMax = 12 * time.Second
	// More pictures than any real encoder sends in one segment
	maxSamples = 3000
	// A larger step in the encoder's clock is a broken clock, not a pause.
	maxClockStep = 10 * time.Second
	maxSide      = 4096
)

// Refusals an encoder's settings can cause. The text goes to the relay's log, for whoever helps the creator.
var (
	errNoVideo      = errors.New("no video: the encoder sent sound only")
	errVideoCodec   = errors.New("unsupported video: H.264 (Baseline, Main or High, 8-bit 4:2:0) is needed")
	errAudioCodec   = errors.New("unsupported audio: AAC-LC is needed")
	errManyTracks   = errors.New("more than one video or audio track")
	errPictureSize  = errors.New("unsupported picture size")
	errKeyframes    = errors.New("the key frame interval is longer than 12 seconds; set it to 2")
	errClock        = errors.New("the encoder's clock jumped")
	errNewSettings  = errors.New("the encoder changed its settings while on air")
	errTooManyFrame = errors.New("too many frames")
)

// Segment is one finished piece of a stream.
type Segment struct {
	data     []byte
	duration time.Duration
	at       time.Time
}

// Muxer turns one encoder connection into fragmented MP4 segments, without touching the pictures or the sound.
type Muxer struct {
	sps, pps []byte
	info     h264.SPS
	audio    *mpeg4audio.AudioSpecificConfig
	began    time.Time
	emit     func(Segment) error

	started   bool
	zero      time.Duration
	lastDTS   time.Duration
	pending   *fmp4.Sample
	pendingAt time.Duration

	segStart time.Duration
	video    []*fmp4.Sample
	sound    []*fmp4.Sample
	// Audio time in samples: counted, not read, because RTMP rounds it to milliseconds
	audioNext, audioBase int64
	parts                uint32
}

// newMuxer checks the tracks an encoder announced;
// began is when its first picture came.
func newMuxer(tracks []*gortmplib.Track, began time.Time, emit func(Segment) error) (*Muxer, error) {
	m := &Muxer{emit: emit, began: began}
	for _, t := range tracks {
		switch c := t.Codec.(type) {
		case *rtmpcodecs.H264:
			if m.sps != nil {
				return nil, errManyTracks
			}
			m.sps, m.pps = c.SPS, c.PPS
			if len(c.SPS) < 4 || len(c.PPS) == 0 || m.info.Unmarshal(c.SPS) != nil {
				return nil, errVideoCodec
			}
			if p := m.info.ProfileIdc; p != 66 && p != 77 && p != 100 {
				return nil, errVideoCodec
			}
			if w, h := m.info.Width(), m.info.Height(); w < 16 || h < 16 || w > maxSide || h > maxSide {
				return nil, errPictureSize
			}
		case *rtmpcodecs.MPEG4Audio:
			if m.audio != nil {
				return nil, errManyTracks
			}
			a := c.Config
			if a == nil || a.Type != mpeg4audio.ObjectTypeAACLC || a.ExtensionType != 0 || a.FrameLengthFlag || a.ChannelConfig < 1 || a.ChannelConfig > 6 || a.SampleRate < 8000 || a.SampleRate > 96000 {
				return nil, errAudioCodec
			}
			m.audio = a
		default:
			if t.Codec.IsVideo() {
				return nil, errVideoCodec
			}
			return nil, errAudioCodec
		}
	}
	if m.sps == nil {
		return nil, errNoVideo
	}
	return m, nil
}

// Init is the initialization segment: the codec settings every later segment needs.
func (m *Muxer) Init() ([]byte, error) {
	init := fmp4.Init{Tracks: []*fmp4.InitTrack{{ID: 1, TimeScale: videoScale, Codec: &codecs.H264{SPS: m.sps, PPS: m.pps}}}}
	if m.audio != nil {
		init.Tracks = append(init.Tracks, &fmp4.InitTrack{ID: 2, TimeScale: uint32(m.audio.SampleRate), Codec: &codecs.MPEG4Audio{Config: *m.audio}})
	}
	var buf seekablebuffer.Buffer
	if err := init.Marshal(&buf); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Master is the playlist naming the one quality there is. peak is in bits a second.
func (m *Muxer) Master(peak int) string {
	list := fmt.Sprintf("avc1.%02x%02x%02x", m.sps[1], m.sps[2], m.sps[3])
	if m.audio != nil {
		list += ",mp4a.40.2"
	}
	fps := ""
	if f := m.info.FPS(); f >= 1 && f <= 240 {
		fps = fmt.Sprintf(",FRAME-RATE=%.3f", f)
	}
	return fmt.Sprintf("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d%s,CODECS=%q\n%s/index.m3u8\n",
		peak, m.info.Width(), m.info.Height(), fps, list, rendition)
}

// Elapsed is how much video has come since the first key frame.
func (m *Muxer) Elapsed() time.Duration {
	if !m.started {
		return 0
	}
	return m.lastDTS
}

func ticks(d time.Duration, scale int64) int64 { return int64(d) / 1000 * scale / 1_000_000 }

// Video takes one picture (its NAL units).
func (m *Muxer) Video(pts, dts time.Duration, au [][]byte) error {
	key := false
	picture := make([][]byte, 0, len(au))
	for _, nal := range au {
		switch h264.NALUType(nal[0] & 0x1F) {
		case h264.NALUTypeSPS:
			if string(nal) != string(m.sps) {
				return errNewSettings
			}
		case h264.NALUTypePPS:
			if string(nal) != string(m.pps) {
				return errNewSettings
			}
		case h264.NALUTypeAccessUnitDelimiter:
		case h264.NALUTypeIDR:
			key = true
			picture = append(picture, nal)
		default:
			picture = append(picture, nal)
		}
	}
	if len(picture) == 0 {
		return nil
	}
	if key {
		// Also in the picture itself: ffmpeg reads only the first init file of a playlist, and a recording has one for
		// each time the encoder connected.
		picture = append([][]byte{m.sps, m.pps}, picture...)
	}
	if !m.started {
		if !key {
			return nil
		}
		m.started, m.zero = true, dts
	}
	offset := pts - dts
	dts -= m.zero
	if m.pending != nil {
		if step := dts - m.lastDTS; step > maxClockStep || step < -time.Second {
			return errClock
		} else if step <= 0 {
			dts = m.lastDTS + time.Millisecond
		}
	}
	if offset < 0 || offset > maxClockStep {
		return errClock
	}
	m.flushPending(dts)
	if key && dts-m.segStart >= segmentMin {
		if err := m.cut(dts); err != nil {
			return err
		}
	}
	if dts-m.segStart > segmentMax {
		return errKeyframes
	}
	if len(m.video) > maxSamples || len(m.sound) > maxSamples {
		return errTooManyFrame
	}
	s := &fmp4.Sample{}
	if err := s.FillH264(int32(ticks(offset, videoScale)), picture); err != nil {
		return errVideoCodec
	}
	s.IsNonSyncSample = !key
	m.pending, m.pendingAt, m.lastDTS = s, dts, dts
	return nil
}

// flushPending: a picture lasts until the next one, so it joins its segment when that one arrives.
func (m *Muxer) flushPending(next time.Duration) {
	if m.pending == nil {
		return
	}
	m.pending.Duration = uint32(ticks(next, videoScale) - ticks(m.pendingAt, videoScale))
	m.video = append(m.video, m.pending)
	m.pending = nil
}

// Audio takes one AAC frame.
func (m *Muxer) Audio(at time.Duration, frame []byte) error {
	if !m.started || m.audio == nil || at < m.zero || len(frame) == 0 {
		return nil
	}
	rate := int64(m.audio.SampleRate)
	now := ticks(at-m.zero, rate)
	drift := now - m.audioNext
	switch {
	case m.audioNext == 0 && len(m.sound) == 0:
		m.audioNext, m.audioBase = now, now
	case drift > int64(maxClockStep/time.Second)*rate:
		return errClock
	case drift > rate/10:
		// A hole in the sound: the frame before it lasts longer, so sound and picture stay together
		if n := len(m.sound); n > 0 {
			m.sound[n-1].Duration += uint32(drift)
		} else {
			m.audioBase += drift
		}
		m.audioNext += drift
	case drift < -rate/10:
		return nil
	}
	if len(m.sound) > maxSamples {
		return errTooManyFrame
	}
	m.sound = append(m.sound, &fmp4.Sample{Duration: aacFrame, Payload: frame})
	m.audioNext += aacFrame
	return nil
}

// cut ends the segment being made at end.
func (m *Muxer) cut(end time.Duration) error {
	if len(m.video) == 0 {
		return nil
	}
	m.parts++
	part := fmp4.Part{SequenceNumber: m.parts, Tracks: []*fmp4.PartTrack{{ID: 1, BaseTime: uint64(ticks(m.segStart, videoScale)), Samples: m.video}}}
	if len(m.sound) > 0 {
		part.Tracks = append(part.Tracks, &fmp4.PartTrack{ID: 2, BaseTime: uint64(m.audioBase), Samples: m.sound})
	}
	// Room for all of it at once: a buffer that grows ends up to twice too large, and segments may wait in memory
	size := 4096
	for _, samples := range [][]*fmp4.Sample{m.video, m.sound} {
		for _, s := range samples {
			size += len(s.Payload) + 16
		}
	}
	var buf seekablebuffer.Buffer
	buf.Grow(size)
	if err := part.Marshal(&buf); err != nil {
		return err
	}
	s := Segment{data: buf.Bytes(), duration: end - m.segStart, at: m.began.Add(m.segStart)}
	m.segStart, m.video, m.sound, m.audioBase = end, nil, nil, m.audioNext
	return m.emit(s)
}

// Close sends what is left when the encoder goes: up to the last whole picture.
func (m *Muxer) Close() error {
	if m.pending == nil {
		return nil
	}
	frame := 33 * time.Millisecond
	if n := len(m.video); n > 0 {
		frame = time.Duration(m.video[n-1].Duration) * time.Second / videoScale
	}
	end := m.pendingAt + frame
	m.flushPending(end)
	return m.cut(end)
}
