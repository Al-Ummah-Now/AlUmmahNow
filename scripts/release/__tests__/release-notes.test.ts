import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReleaseNotes, renderReleaseNotes } from '../release-notes.ts';

test('routes shared changes to both products and keeps bilingual public notes separate from technical details', () => {
	const notes = buildReleaseNotes({
		tag: 'v2026.12.12.5', previousTag: 'v2026.12.12.4', publishedAt: '2026-12-13T01:00:00Z',
		pulls: [
			{ number: 10, title: 'fix(web): Make seeking smoother (#9)', body: 'Release note: Seeking is smoother.\nRelease note (ar): أصبح الانتقال داخل المرئي أكثر سلاسة.', files: ['apps/web/a.ts'] },
			{ number: 11, title: 'fix: Security fix with sensitive details', body: '', files: ['packages/shared-types/a.ts'], security: true },
			{ number: 12, title: 'feat(admin): Search the settings', body: '', files: ['apps/admin-api/migrations/0070_search.sql'] },
		],
		deployed: [{ app: 'admin-web', worker: 'admin-live', candidate: 'abc', previous: 'xyz' }],
		migrations: ['apps/admin-api/migrations/0070_search.sql'],
	});
	const [site, admin] = notes.products;
	assert.deepEqual(site.technical.map((entry) => entry.pr), [10, 11]);
	assert.deepEqual(admin.technical.map((entry) => entry.pr), [11, 12]);
	assert.equal(site.highlights[0].ar, 'أصبح الانتقال داخل المرئي أكثر سلاسة.');
	assert.equal(site.highlights[1].en, 'Security fix');
	assert.equal(site.technical[1].title, 'Security fix');
	assert.deepEqual(admin.migrations, ['apps/admin-api/migrations/0070_search.sql']);
	assert.equal(admin.deployed[0].version, 'abc');
	assert.match(renderReleaseNotes({ ...notes, status: 'rolled-back', rollbackUrl: 'https://example.com/run', rollbackReason: 'Playback was interrupted.' }), /Rolled back/);
	assert.match(renderReleaseNotes({ ...notes, status: 'rolled-back', rollbackReason: 'Playback was interrupted.' }), /^Reason \(English\): Playback was interrupted\.$/m);
	assert.doesNotMatch(renderReleaseNotes(notes), /sensitive details/);
});
