/**
 * Platform settings → Retention (#1432): the admin copy (`{restoreDays}`, `{errorDays}`) promises a deletion
 * made now the configured restore window (an earlier one keeps its own), and the Errors page's window in force. Its own file because
 * lib/retention-params.ts loads the auth client (the full install has it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toTranslatorDefaults } from '../src/lib/retention-params';

describe('retention copy defaults', () => {
  it('a deletion now is promised the configured window, not a longer one an earlier deletion keeps', () => {
    assert.deepEqual(toTranslatorDefaults({ softDeleteDays: 7, effectiveErrorDays: 14 }), { restoreDays: 7, errorDays: 14 });
  });
});
