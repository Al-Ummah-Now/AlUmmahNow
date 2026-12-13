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

test('prefers the feature note and omits internal and untranslated notes', () => {
	const pull = (number: number, title: string, body: string) => ({ number, title, body, files: ['apps/web/page.tsx'] });
	const { products: [site] } = buildReleaseNotes({
		tag: 'v2026.12.13', previousTag: null, publishedAt: '2026-12-13T00:00:00Z',
		pulls: [
			pull(1, 'fix(web): seek', 'Release note: You can seek again.\nRelease note (ar): يمكنك التنقل داخل المرئي مجددًا.'),
			pull(2, 'feat(web): downloads', 'Release note: Save videos for offline viewing.\nRelease note (ar): احفظ المرئيات لمشاهدتها دون اتصال.'),
			pull(3, 'chore(web): tests', 'Release note: none'),
			pull(4, 'feat(web): unfinished note', 'Release note: Browse the library.'),
		],
		deployed: [], migrations: [],
	});
	assert.equal(site.summary.en, 'Save videos for offline viewing.');
	assert.equal(site.highlights.length, 2);
	assert.equal(site.technical.length, 4);
});
