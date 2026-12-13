import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previousTag } from './release-tag.ts';
import { buildReleaseNotes, renderReleaseNotes, type ReleaseNotes } from './release-notes.ts';
import type { Released } from './promote.ts';

const repository = 'Al-Ummah-Now/AlUmmahNow';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (...args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const api = (path: string) => `repos/${repository}/${path}`;
const pages = <T>(path: string): T[] => JSON.parse(gh('api', '--paginate', '--slurp', api(path))).flat();

function writeRelease(notes: ReleaseNotes, exists: boolean) {
	const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
	try {
		const asset = join(dir, 'release-notes.json');
		const body = join(dir, 'body.md');
		writeFileSync(asset, JSON.stringify(notes, null, 2) + '\n');
		writeFileSync(body, renderReleaseNotes(notes));
		if (exists) {
			gh('release', 'upload', notes.tag, asset, '--clobber', '-R', repository);
			gh('release', 'edit', notes.tag, '--notes-file', body, '-R', repository);
		} else {
			gh('release', 'create', notes.tag, asset, '--verify-tag', '--title', notes.tag, '--notes-file', body, '-R', repository);
		}
		process.stdout.write(`Updated release notes for ${notes.tag}.\n`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

type GitHubRelease = { tag_name: string; published_at: string | null; assets: { name: string; id: number }[]; draft: boolean };
const releases = () => pages<GitHubRelease>('releases?per_page=100').filter((item) => !item.draft);

function readNotes(release: GitHubRelease): ReleaseNotes | null {
	const asset = release.assets.find((item) => item.name === 'release-notes.json');
	return asset ? JSON.parse(gh('api', '-H', 'Accept: application/octet-stream', api(`releases/assets/${asset.id}`))) : null;
}

function publish(tag: string) {
	const result = JSON.parse(readFileSync('release-result.json', 'utf8')) as { env: string; status: string; released: Released[] };
	if (result.env !== 'production' || result.status !== 'promoted') throw new Error('Production promotion record is required');
	const history = releases();
	const existing = history.find((item) => item.tag_name === tag);
	const lastPublished = previousTag(history.map((item) => item.tag_name), tag);
	// Before the first release asset, successful tagged workflow runs record the release history.
	const lastRun = lastPublished ? null : previousTag(
		pages<{ workflow_runs: { head_branch: string }[] }>('actions/workflows/release.yml/runs?event=push&status=success&per_page=100')
			.flatMap((page) => page.workflow_runs.map((item) => item.head_branch)),
		tag,
	);
	const previous = lastPublished ?? lastRun;
	const range = previous ? `${previous}..${tag}` : tag;
	const commits = git('rev-list', '--first-parent', range).split('\n').filter(Boolean);
	type PullResult = { number: number; title: string; body: string | null; merged_at: string | null; base: { ref: string }; labels: { name: string }[] };
	const pulls = new Map<number, PullResult>();
	for (const sha of commits) {
		for (const pull of pages<PullResult>(`commits/${sha}/pulls?per_page=100`)) {
			if (pull.merged_at && pull.base.ref === 'main') pulls.set(pull.number, pull);
		}
	}
	const migrations = (previous ? git('diff', '--name-only', '--diff-filter=A', previous, tag) : git('ls-tree', '-r', '--name-only', tag))
		.split('\n').filter((path) => /\/migrations\/[^/]+\.sql$/.test(path));
	const notes = buildReleaseNotes({
		tag, previousTag: previous, publishedAt: existing?.published_at ?? new Date().toISOString(), migrations,
		deployed: result.released,
		pulls: [...pulls.values()].reverse().map((pull) => ({
			number: pull.number,
			title: pull.title,
			body: pull.body ?? '',
			files: pages<{ filename: string }>(`pulls/${pull.number}/files?per_page=100`).map((file) => file.filename),
			security: /\bsecurity\b/i.test(pull.title) || pull.labels.some(({ name }) => /\bsecurity\b/i.test(name)),
		})),
	});
	writeRelease(notes, Boolean(existing));
}

function markRollback(path: string, rollbackUrl: string) {
	const rollbackReason = process.env.ROLLBACK_REASON?.replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
	const withdrawn = new Set<string>(JSON.parse(readFileSync(path, 'utf8')));
	if (!withdrawn.size) return;
	for (const release of releases()) {
		const notes = readNotes(release);
		if (!notes || !notes.products.some((item) => item.deployed.some(({ version }) => withdrawn.has(version)))) continue;
		writeRelease({ ...notes, status: 'rolled-back', rollbackUrl, rollbackReason }, true);
	}
}

const [action, value, rollbackUrl] = process.argv.slice(2);
if (action === 'publish' && value) publish(value);
else if (action === 'rollback' && value && rollbackUrl) markRollback(value, rollbackUrl);
else throw new Error('Expected publish <tag> or rollback <record> <run URL>');
