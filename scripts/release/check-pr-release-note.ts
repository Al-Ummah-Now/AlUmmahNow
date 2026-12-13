import { readFileSync } from 'node:fs';
import { releaseNoteError } from './release-note-lines.ts';

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8')) as {
	pull_request: { body: string | null; user: { login: string } };
};
const pr = event.pull_request;
const paths = readFileSync(process.argv[2], 'utf8').split('\n');

if (pr.user.login !== 'dependabot[bot]' && paths.some((path) => /^(apps|packages)\//.test(path))) {
	const error = releaseNoteError(pr.body ?? '');
	if (error) {
		console.error(`::error::${error}`);
		process.exitCode = 1;
	}
}
