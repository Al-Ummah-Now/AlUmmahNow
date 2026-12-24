/**
 * What OBS's Recording page needs to send a stream over HTTPS: ffmpeg writes the master list, the picture's own
 * list and the pieces where the live edge looks for them. The same values as the desktop app's OBS profile, which
 * its workflow streams with from a real OBS.
 */
import type { LiveIngest } from '@al-ummah/shared-types';

export interface ObsRecording {
  type: string;
  outputType: string;
  url: string;
  container: string;
  muxer: string;
  keyframes: string;
  video: string;
  videoSettings: string;
  audio: string;
}

export function obsRecording(ingest: Pick<LiveIngest, 'url' | 'streamKey'>): ObsRecording {
  const target = `${ingest.url.replace(/\/+$/, '')}/${ingest.streamKey}`;
  return {
    type: 'Custom Output (FFmpeg)',
    outputType: 'Output to URL',
    url: `${target}/%v/index.m3u8`,
    container: 'hls',
    muxer: [
      'hls_time=2 hls_list_size=6 hls_segment_type=fmp4 hls_flags=independent_segments+program_date_time hls_start_number_source=epoch',
      // OBS stops for good at the first refused connection without ignore_io_errors. The master list and the init
      // file are sent again and again: ffmpeg sends them once and does not see that they were lost
      'method=PUT http_persistent=0 ignore_io_errors=1 master_pl_publish_rate=3 hls_fmp4_init_resend=1',
      `master_pl_name=master.m3u8 var_stream_map=v:0,a:0,name:720 hls_fmp4_init_filename=init.mp4 hls_segment_filename=${target}/%v/seg_%d.m4s`,
    ].join(' '),
    keyframes: '60',
    video: 'libx264',
    videoSettings: 'preset=veryfast tune=zerolatency profile=main sc_threshold=0',
    audio: 'aac',
  };
}
