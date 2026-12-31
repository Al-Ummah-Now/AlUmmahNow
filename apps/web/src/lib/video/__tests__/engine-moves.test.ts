/**
 * Video.js's HLS engine never moves the playhead over a seek of the viewer that is still on its way: its own moves go
 * through `moveSoon` (patches/video.js@*.patch; the behaviour: e2e/player/seek-again.spec.ts). A Video.js upgrade that
 * brings a new move, or a patch that no longer covers one, fails here.
 */
import fs from 'fs';
import path from 'path';

const dist = path.dirname(require.resolve('video.js/dist/video.cjs.js'));

/** Moves that cannot take a seek away, so they stay immediate */
const DIRECT = [
  'this.tech_.setCurrentTime(startPoint);', // the start of a live stream: the engine ignores the very next `seeking`
  'this.tech_.setCurrentTime(currentTime);', // to where the playhead is, read in the same step (a stall)
  'this.tech_.setCurrentTime(currentTime);', // the same, when the picture ran out before the sound
  'this.tech_.setCurrentTime(nextRange.start(0) + TIME_FUDGE_FACTOR);', // in skipTheGap_, itself run by moveSoon
  'this.tech_.setCurrentTime(time);', // `seekTo`, an option nothing calls
];

it.each(['video.cjs.js', 'video.es.js', 'video.js'])('%s: every move of the engine waits for a seek on its way', (file) => {
  const lines = fs.readFileSync(path.join(dist, file), 'utf8').split('\n');
  const moves = lines.filter((line) => line.includes('this.tech_.setCurrentTime(')).map((line) => line.trim().replace(/;\s*\/\/.*$/, ';'));
  expect(moves.filter((line) => !line.includes('moveSoon(this.tech_, '))).toEqual(DIRECT);
  expect(moves.filter((line) => line.includes('moveSoon(this.tech_, '))).toHaveLength(6);
  expect(lines.filter((line) => /this\.skipTheGap_\(/.test(line)).map((line) => line.trim())).toEqual(['moveSoon(this.tech_, () => this.skipTheGap_(this.tech_.currentTime()));']);
});

it.each(['video.cjs.js', 'video.es.js', 'video.js'])('%s: Play at the end leaves the way back to the start to the browser', (file) => {
  const lines = fs.readFileSync(path.join(dist, file), 'utf8').split('\n').map((line) => line.trim());
  /** The code after `first`, without comments */
  const after = (first: string, count: number) => lines.slice(lines.indexOf(first) + 1).filter((line) => !line.startsWith('//')).slice(0, count);
  expect(after("const isReplay = this.hasClass('vjs-ended');", 2)).toEqual(['if (isReplay) {', "this.resetProgressBar_(isSafariOrIOS && !this.techGet_('seeking'));"]);
  expect(after('resetProgressBar_(toStart = true) {', 3)).toEqual(['if (toStart) {', 'this.currentTime(0);', '}']);
});
