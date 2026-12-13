import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleUpdate, UPDATE_SNOOZE_MS } from '../../../packages/shared-types/src/web-version.ts';

test('only snoozes the dismissed version and expires the snooze after thirty minutes', () => {
	const snooze = { version: 'new', until: UPDATE_SNOOZE_MS };
	assert.equal(visibleUpdate('old', 'old', null, 0), null);
	assert.equal(visibleUpdate('old', 'new', snooze, 0), null);
	assert.equal(visibleUpdate('old', 'newer', snooze, 0), 'newer');
	assert.equal(visibleUpdate('old', 'new', snooze, UPDATE_SNOOZE_MS), 'new');
});
