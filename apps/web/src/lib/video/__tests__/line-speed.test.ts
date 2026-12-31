/**
 * Chrome's estimate of the line counts only until a part of the video was measured (patches/video.js@*.patch; the behaviour:
 * e2e/player/line-speed.spec.ts). A Video.js upgrade that measures in a new place fails here.
 */
import fs from 'fs';
import path from 'path';

const dist = path.dirname(require.resolve('video.js/dist/video.cjs.js'));

it.each(['video.cjs.js', 'video.es.js', 'video.js'])('%s: what was measured replaces the estimate', (file) => {
  const lines = fs.readFileSync(path.join(dist, file), 'utf8').split('\n').map((line) => line.trim());
  const before = (line: string) => lines.flatMap((l, i) => (l.startsWith(line) ? [lines[i - 1]] : []));
  for (const measured of ['this.bandwidth = stats.bandwidth;', 'this.bandwidth = 1;', 'this.bandwidth = switchCandidate.playlist.']) {
    expect(before(measured)).toEqual(['this.bandwidthMeasured_ = true;']);
  }
  expect(lines.filter((line) => line.includes('useNetworkInformationApi && '))).toEqual([
    'if (this.options_.useNetworkInformationApi && networkInformation && !this.playlistController_.mainSegmentLoader_.bandwidthMeasured_) {',
  ]);
});
