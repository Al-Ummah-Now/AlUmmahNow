#!/usr/bin/env bash
# Makes the live fixtures: the pieces OBS sends over HTTPS, with today's settings (ts) and those before them (fmp4),
# written to disk instead of a server. The muxer options are the ones of src/lib/live/obs-recording.ts.
set -euo pipefail
cd "$(dirname "$0")"
make() { # folder, extension, muxer options
  rm -rf "$1" && mkdir "$1"
  ffmpeg -hide_banner -loglevel error \
    -f lavfi -i testsrc2=size=320x180:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 40 -map 0:v -map 1:a \
    -c:v libx264 -preset veryfast -tune zerolatency -profile:v main -pix_fmt yuv420p -sc_threshold 0 -g 60 -b:v 60k -maxrate 80k -bufsize 120k \
    -c:a aac -b:a 32k -ac 2 -flags +global_header \
    -f hls -hls_time 2 -hls_list_size 0 -hls_flags independent_segments -start_number 1766900000 \
    -hls_segment_filename "$1/seg_%d.$2" "${@:3}" "$1/list.m3u8"
  rm "$1/list.m3u8"
}
make ts ts -hls_segment_type mpegts
make fmp4 m4s -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4
