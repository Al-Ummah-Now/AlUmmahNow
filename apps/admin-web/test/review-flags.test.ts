/** The rules of the review page: what held a video, where a picture may be read from, when the player starts, what was decided. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewFindingView } from '../src/lib/api/review';
import { decisionsOf, decisiveFlags, flagPicture, flagTime, flagWords, sortFlags, sureness } from '../src/lib/review-flags';

const flag = (extra: Partial<ReviewFindingView>): ReviewFindingView =>
  ({ id: 'f', source: 'frame', category: 'disturbing', score: 0.5, at_ms: null, end_ms: null, media_key: null, text: null, quran_ref: null, model: 'm', rationale: null, ...extra }) as ReviewFindingView;

describe('what the hold rests on', () => {
  const list = [flag({ id: 'weak', category: 'violent_extremism', score: 0.4 }), flag({ id: 'strong', category: 'violent_extremism', score: 0.9 }), flag({ id: 'other', category: 'spam', score: 1 })];
  it('is what the server names', () => {
    assert.deepEqual([...decisiveFlags({ hold_cause: 'escalation', route: 'hold' }, [...list, flag({ id: 'named', decisive: 1 })])], ['named']);
  });
  it('is, for an older review, the strongest finding of the kind it was held for', () => {
    assert.deepEqual([...decisiveFlags({ hold_cause: 'escalation', route: 'hold' }, list)], ['strong']);
  });
  it('is nothing when it passed, failed or was appealed', () => {
    assert.equal(decisiveFlags({ hold_cause: null, route: 'approve' }, [flag({ decisive: 1 })]).size, 0);
    for (const cause of ['check_failed', 'budget', 'appeal']) assert.equal(decisiveFlags({ hold_cause: cause, route: 'hold' }, list).size, 0, cause);
  });
  it('comes first, then the rest by time', () => {
    const sorted = sortFlags([flag({ id: 'none' }), flag({ id: 'late', at_ms: 9 }), flag({ id: 'early', at_ms: 1 }), flag({ id: 'held', at_ms: 99 })], new Set(['held']));
    assert.deepEqual(sorted.map((f) => f.id), ['held', 'early', 'late', 'none']);
  });
});

it('says in words how sure the check was', () => {
  assert.deepEqual([0.9, 0.7, 0.4, 0.12].map(sureness), ['very', 'fairly', 'unsure', 'weak']);
});

describe('a picture', () => {
  const hosts = ['images.site.example'];
  it('that was stored is read through this site', () => {
    assert.equal(flagPicture('r/1', 'review/v/1.jpg', hosts), '/api/review-media/r%2F1?key=review%2Fv%2F1.jpg');
  });
  it('is never asked from another address', () => {
    assert.equal(flagPicture('r', 'https://images.site.example/a.jpg', hosts), 'https://images.site.example/a.jpg');
    const files = { 'https://images.site.example/a.jpg': 'https://images.site.example/signed.jpg', 'https://images.site.example/b.jpg': 'https://elsewhere.example/b.jpg' };
    assert.equal(flagPicture('r', 'https://images.site.example/a.jpg', hosts, files), files['https://images.site.example/a.jpg']);
    assert.equal(flagPicture('r', 'https://images.site.example/b.jpg', hosts, files), null);
    for (const key of ['https://elsewhere.example/a.jpg', 'http://images.site.example/a.jpg', 'https://images.site.example:8443/a.jpg', 'https://me@images.site.example/a.jpg', '//images.site.example/a.jpg', 'javascript:alert(1)', 'data:image/png;base64,AA', 'x.jpg', '', null])
      assert.equal(flagPicture('r', key, hosts), null, String(key));
  });
});

describe('a time', () => {
  it('starts the player three seconds before, never before the start', () => {
    assert.deepEqual(flagTime(flag({ at_ms: 10_000 })), { kind: 'exact', from: 10_000, to: null, play: 7000 });
    assert.equal(flagTime(flag({ at_ms: 1000 }))!.play, 0);
    assert.equal(flagTime(flag({})), null);
  });
  it('of older speech is the whole passage, played from its start', () => {
    const speech = { source: 'transcript' as const, at_ms: 60_000, end_ms: 90_000 };
    assert.deepEqual(flagTime(flag({ ...speech, time_approx: 1 })), { kind: 'passage', from: 60_000, to: 90_000, play: 60_000 });
    assert.equal(flagTime(flag({ ...speech, quote: 'x' }))!.kind, 'exact');
    assert.equal(flagTime(flag({ ...speech, quote: 'x', time_approx: 1 }))!.kind, 'about');
  });
});

describe('the words', () => {
  it('are marked inside their passage', () => {
    assert.deepEqual(flagWords(flag({ text: 'one two three', quote: 'two' })), { before: 'one ', quote: 'two', after: ' three', cut: false });
    assert.equal(flagWords(flag({ text: 'one', quote: 'two' }))!.quote, 'two');
  });
  it('of an older check are only the start when they were cut', () => {
    assert.equal(flagWords(flag({ text: 'a'.repeat(500) }))!.cut, true);
    assert.equal(flagWords(flag({ text: 'short' }))!.cut, false);
    assert.equal(flagWords(flag({})), null);
  });
});

it('lists every decision, newest first, and nothing that was only recorded or is still open', () => {
  const row = (id: string, extra: object) => ({ id, status: 'approved', mode: 'enforce', route: 'hold', decision: null, reason_code: null, decided_at: null, decided_by: null, created_at: '1', checked_at: '2026-01-01', appeal_of: null, note: null, ...extra });
  const history = [
    row('open', { status: 'in_review' }),
    row('recorded', { status: 'shadow', mode: 'shadow', route: 'approve' }),
    row('passed', { route: 'approve' }),
    row('rejected', { status: 'rejected', decision: 'reject', decided_at: '2026-01-02', reason_code: 'spam_scam', note: 'n' }),
    row('appeal', { decision: 'approve', decided_at: '2026-01-03', appeal_of: 'rejected' }),
  ];
  const rows = decisionsOf({ review: { id: 'appeal' }, history } as unknown as Parameters<typeof decisionsOf>[0]);
  assert.deepEqual(rows.map((r) => [r.id, r.outcome, r.current, r.appeal]), [['appeal', 'approve', true, true], ['rejected', 'reject', false, false], ['passed', 'passed', false, false]]);
});
