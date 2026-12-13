import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseNoteError } from '../release-note-lines.ts';

test('requires bilingual plain notes unless internal', () => {
	assert.equal(releaseNoteError('Release note: none'), undefined);
	assert.equal(releaseNoteError('Release note: Save the video.\r\nRelease note (ar): احفظ المرئي.'), undefined);
	assert.match(releaseNoteError('Release note: <plain English>\nRelease note (ar): <Arabic>')!, /plain English/);
	assert.match(releaseNoteError('Release note:\n## Checks')!, /plain English/);
	for (const ar of ['', 'English', 'العربية 1', 'نص Latin', 'نص · آخر']) {
		assert.match(releaseNoteError(`Release note: Update the player.\nRelease note (ar): ${ar}`)!, /no Latin letters, ASCII digits, or middle dots/);
	}
});

test('every recorded production release has bilingual editorial history', async () => {
	const { default: legacy } = await import('../../../apps/admin-api/src/lib/release-notes-legacy.ts');
	const { archived: history } = await import('../../../apps/admin-api/src/lib/release-notes-history-data.ts');
	assert.deepEqual(Object.keys(history).sort(), legacy.map(({ tag }) => tag).sort());
	for (const products of Object.values(history)) {
		for (const copy of Object.values(products)) {
			assert.ok(copy);
			const { summary, highlights } = copy;
			assert.ok(highlights.length >= 1 && highlights.length <= 4);
			for (const { en, ar } of [summary, ...highlights]) {
				assert.equal(releaseNoteError(`Release note: ${en}\nRelease note (ar): ${ar}`), undefined);
			}
		}
	}
});
