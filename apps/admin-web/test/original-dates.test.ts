/** "Use original dates" (app/(protected)/imports/original-dates): what may be done when, and its sentences. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ORIGINAL_DATE_LISTS, type OriginalDatesRun } from '@al-ummah/shared-types';
import { createTranslator, type MessageKey } from '../src/i18n/translate';
import { originalDatesLists, originalDatesStatus, originalDatesSteps } from '../src/app/(protected)/imports/original-dates/model';

const run = (phase: OriginalDatesRun['phase'], status: string, extra: Partial<OriginalDatesRun> = {}) => ({
  id: 'r', channelId: 'c', batchId: null, phase, includeChosen: false, total: 9, counts: { change: 3, right: 2, chosen: 2, unknown: 1, gone: 1 },
  chosenChangeable: 1, changed: 0, restored: 0, kept: 0, job: { id: 'j', status }, ...extra,
}) as OriginalDatesRun;

describe('original dates', () => {
  it('offers a change only after a finished check, and undo for whatever was changed', () => {
    assert.deepEqual(originalDatesSteps(null), { check: true, apply: false, undo: false });
    assert.deepEqual(originalDatesSteps(run('check', 'running')), { check: false, apply: false, undo: false });
    assert.deepEqual(originalDatesSteps(run('check', 'succeeded')), { check: true, apply: true, undo: false });
    assert.deepEqual(originalDatesSteps(run('check', 'failed')), { check: true, apply: false, undo: false });
    assert.deepEqual(originalDatesSteps(run('apply', 'retrying', { changed: 1 })), { check: false, apply: false, undo: false });
    assert.deepEqual(originalDatesSteps(run('apply', 'failed', { changed: 1 })), { check: true, apply: false, undo: true });
    assert.deepEqual(originalDatesSteps(run('undo', 'succeeded', { restored: 3 })), { check: true, apply: false, undo: false });
  });

  it('says where the run is, in both languages', () => {
    for (const locale of ['en', 'ar'] as const) {
      const t = createTranslator(locale);
      for (const phase of ['check', 'apply', 'undo'] as const) for (const status of ['queued', 'succeeded', 'failed', 'cancelled']) {
        const { key, count } = originalDatesStatus(run(phase, status));
        assert.notEqual(t(key, { count }), key);
      }
      for (const list of ORIGINAL_DATE_LISTS) for (const part of ['lists', 'listNotes']) assert.notEqual(t(`imports.originalDates.${part}.${list}` as MessageKey), `imports.originalDates.${part}.${list}`);
    }
    assert.equal(originalDatesStatus(run('check', 'succeeded', { counts: { change: 0, right: 9, chosen: 0, unknown: 0, gone: 0 } })).key, 'imports.originalDates.status.nothing');
  });

  it('counts each list', () => {
    assert.deepEqual(originalDatesLists(run('apply', 'succeeded', { kept: 4 })).map((l) => l.count), [3, 2, 1, 4]);
  });
});
