import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collect, issueBody, title } from '../vendor-degraded-issue.ts';

const note = { provider: 'bunny', what: 'the processing clip', kind: 'encode-slow', waitedS: 1260, videos: [{ id: 'v1', status: 'processing', progress: 0 }] };

describe('vendor-degraded-issue', () => {
  it('collects the notes of skipped tests only', () => {
    const list = collect([
      { id: 'a', outcome: 'skipped', vendorNotes: [note] },
      { id: 'b', outcome: 'skipped' },
      { id: 'c', outcome: 'unexpected', vendorNotes: [note] },
      { id: 'd', outcome: 'expected', vendorNotes: [] },
    ]);
    assert.deepEqual(list.map((d) => d.test), ['a']);
  });

  it('one issue per target, with the numbers and no pipes in cells', () => {
    assert.equal(title('stage'), 'Bunny stage encode degraded');
    const body = issueBody('stage', [{ test: 'x | y', note: { ...note, detail: 'PATCH → 404 | gone' } }], 'https://run', '2026-12-14');
    assert.match(body, /longest wait 1260 s/);
    assert.match(body, /\| x \\\| y \| the processing clip \| encode not started\/finished in time \| 1260 s \| v1 processing 0% \| PATCH → 404 \\\| gone \|/);
    assert.match(body, /did \*\*not\*\* block the release/);
  });
});
