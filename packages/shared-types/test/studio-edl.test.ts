import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTitleEdit, makeStudioProject, studioEdlSchema, visibleStudioTitles } from '../src/studio-edl.ts';

const title = {
  id: 'title-1',
  startMs: 1000,
  durationMs: 2500,
  text: { ar: 'السلام عليكم', en: 'Peace be upon you' },
  style: { fontFamily: 'Noto Sans Arabic', sizePt: 28, color: '#f7f1e8', position: 'lowerThird' as const },
};
const project = () => makeStudioProject('video-1', 'Opening', 3000, { width: 1280, height: 720 }, 1);

test('serializes titles in the Core EDL v1 shape and clips overlays to the picture', () => {
  const edited = applyTitleEdit(project(), { kind: 'addTitle', title });
  assert.equal(studioEdlSchema.parse(JSON.parse(JSON.stringify(edited))).schemaVersion, 1);
  assert.deepEqual(visibleStudioTitles(edited), [{ ...title, durationMs: 2000 }]);
});

test('replaces and removes a title atomically, leaving the previous revision available for undo', () => {
  const initial = project();
  const edited = applyTitleEdit(initial, { kind: 'addTitle', title });
  const moved = applyTitleEdit(edited, { kind: 'setTitle', title: { ...title, startMs: 500 } });
  assert.equal(visibleStudioTitles(moved)[0]?.startMs, 500);
  assert.equal(visibleStudioTitles(edited)[0]?.startMs, 1000);
  assert.deepEqual(visibleStudioTitles(applyTitleEdit(moved, { kind: 'removeTitle', titleId: title.id })), []);
  assert.throws(() => applyTitleEdit(edited, { kind: 'addTitle', title }));
  assert.deepEqual(visibleStudioTitles(initial), []);
});
