/**
 * Platform settings → Retention (#1432): the admin copy (`{restoreDays}`, `{errorDays}`) uses the
 * windows in force, the longer old one while a shortening is in transition. Its own file because
 * lib/retention-params.ts loads the auth client (the full install has it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toTranslatorDefaults } from '../src/lib/retention-params';

describe('retention copy defaults', () => {
  it('the copy uses the windows in force (the longer old one during a transition)', () => {
    assert.deepEqual(toTranslatorDefaults({ effectiveSoftDeleteDays: 60, effectiveErrorDays: 14 }), { restoreDays: 60, errorDays: 14 });
  });
});
