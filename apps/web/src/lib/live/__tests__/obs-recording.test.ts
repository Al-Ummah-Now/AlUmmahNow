import { obsRecording } from '../obs-recording';

const ingest = { url: 'https://live.example.test/ingest/s1/', streamKey: '1.key' };

/** The options as ffmpeg reads them: name=value, separated by spaces. */
const muxer = Object.fromEntries(obsRecording(ingest).muxer.split(' ').map((o) => [o.slice(0, o.indexOf('=')), o.slice(o.indexOf('=') + 1)]));

describe('the OBS recording settings', () => {
  it('are those of the desktop app’s OBS profile', () => {
    // AlUmmahNowDesktop, ObsProfileExport.cs (FFMCustom): change both together
    expect(obsRecording(ingest).muxer).toBe(
      'hls_time=2 hls_list_size=6 hls_segment_type=mpegts hls_flags=independent_segments+program_date_time hls_start_number_source=epoch '
      + 'method=PUT http_persistent=0 ignore_io_errors=1 master_pl_publish_rate=3 '
      + 'master_pl_name=master.m3u8 var_stream_map=v:0,a:0,name:720 hls_segment_filename=https://live.example.test/ingest/s1/1.key/%v/seg_%d.ts',
    );
  });

  it('send no init file: a lost one ends OBS’s output for good', () => {
    expect(Object.keys(muxer).filter((name) => name.includes('init'))).toEqual([]);
    expect(muxer.hls_segment_type).toBe('mpegts');
    expect(muxer.hls_segment_filename).toMatch(/\/seg_%d\.ts$/);
  });
});
