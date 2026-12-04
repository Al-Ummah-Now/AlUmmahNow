import assert from 'node:assert/strict';
import test from 'node:test';
import { makeStudioProject } from '../src/studio-edl.ts';
import { applyStudioTimelineEdit } from '../src/studio-timeline.ts';

const initial = () => makeStudioProject('main', 'Footage', 10_000, { width: 1280, height: 720 }, 0);
const clips = (p: ReturnType<typeof initial>) => p.tracks[0].clips!;

test('the Core split and join operations round-trip the source, placement and original ID', () => {
  const project = initial();
  const split = applyStudioTimelineEdit(project, { op: 'split', clipId: 'clip', atMs: 3000, newId: 'right' });
  assert.deepEqual(clips(split).map(({ id, inMs, outMs, timelineStartMs }) => [id, inMs, outMs, timelineStartMs]), [
    ['clip', 0, 3000, 0], ['right', 3000, 10_000, 3000],
  ]);
  assert.deepEqual(applyStudioTimelineEdit(split, { op: 'join', leftId: 'clip', rightId: 'right' }), project);
});

test('Core ripple cuts keep the original clip ID on the left, use _r on the right, and shift items', () => {
  const project = initial();
  project.tracks.push({ id: 'titles', kind: 'title', titles: [{
    id: 'title', startMs: 2000, durationMs: 4000, text: { ar: 'أهلًا' },
    style: { fontFamily: 'Noto Sans Arabic', sizePt: 28, color: '#fafafa', position: 'lowerThird' },
  }] });
  project.markers = [{ id: 'marker', timeMs: 7000, title: {} }];
  const edited = applyStudioTimelineEdit(project, { op: 'rippleDeleteRange', startMs: 2500, endMs: 5000 });
  assert.deepEqual(clips(edited).map(({ id, inMs, outMs, timelineStartMs }) => [id, inMs, outMs, timelineStartMs]), [
    ['clip', 0, 2500, 0], ['clip_r', 5000, 10_000, 2500],
  ]);
  assert.equal(edited.markers[0].timeMs, 4500);
  assert.equal(edited.tracks[1].titles![0].durationMs, 1500);
});

test('trim preserves the source-to-timeline mapping, move rejects overlaps, and append starts at the track end', () => {
  const trimmed = applyStudioTimelineEdit(initial(), { op: 'trim', clipId: 'clip', inMs: 1000, outMs: 4000 });
  assert.equal(clips(trimmed)[0].timelineStartMs, 1000);
  const appended = applyStudioTimelineEdit(trimmed, { op: 'append', trackId: 'video', clip: { id: 'added', sourceId: 'source', inMs: 0, outMs: 2000 } });
  assert.equal(clips(appended)[1].timelineStartMs, 4000);
  assert.throws(() => applyStudioTimelineEdit(appended, { op: 'move', clipId: 'added', trackId: 'video', startMs: 2000 }));
  assert.equal(clips(appended)[1].timelineStartMs, 4000);
  const moved = applyStudioTimelineEdit(appended, { op: 'move', clipId: 'added', trackId: 'video', startMs: 7000 });
  assert.equal(clips(moved)[1].timelineStartMs, 7000);
});

test('repeated cuts reserve distinct suffixes even at the EDL ID length limit', () => {
  const project = initial();
  const id = 'x'.repeat(128);
  clips(project)[0].id = id;
  const first = applyStudioTimelineEdit(project, { op: 'rippleDeleteRange', startMs: 5000, endMs: 6000 });
  const second = applyStudioTimelineEdit(first, { op: 'rippleDeleteRange', startMs: 1000, endMs: 2000 });
  assert.deepEqual(clips(second).map((clip) => clip.id), [id, 'x'.repeat(125) + '_r2', 'x'.repeat(126) + '_r']);
});

test('the base source survives edits, unused secondary inputs are pruned, and the last clip is protected', () => {
  const project = initial();
  assert.throws(() => applyStudioTimelineEdit(project, { op: 'rippleDeleteClip', clipId: 'clip' }), /at least one video clip/);
  assert.throws(() => applyStudioTimelineEdit(project, { op: 'rippleDeleteRange', startMs: 0, endMs: 10000 }), /at least one video clip/);
  const source = { ...project.sources[0], id: 'source-2', path: 'aun:video:another' };
  const edited = applyStudioTimelineEdit({ ...project, sources: [...project.sources, source] }, {
    op: 'append', trackId: 'video', clip: { id: 'added', sourceId: source.id, inMs: 0, outMs: 2000 },
  });
  assert.deepEqual(applyStudioTimelineEdit(edited, { op: 'rippleDeleteClip', clipId: 'added' }).sources, project.sources);
});
