export function isArabicReleaseNote(value: string): boolean {
	return /\p{Script=Arabic}/u.test(value) && !/[A-Za-z0-9·]/.test(value);
}

export function releaseNoteLines(body: string) {
	const en = body.match(/^Release note:[ \t]*(.*)$/im)?.[1]?.trim() ?? '';
	const ar = body.match(/^Release note \(ar\):[ \t]*(.*)$/im)?.[1]?.trim() ?? '';
	return { en, ar, internal: /^none$/i.test(en) };
}

export function releaseNoteError(body: string): string | undefined {
	const { en, ar, internal } = releaseNoteLines(body);
	if (internal) return;
	if (!/[A-Za-z]/.test(en) || /\p{Script=Arabic}/u.test(en) || /^<.*>$/.test(en)) {
		return 'Add “Release note: <plain English>” to the PR body, or “Release note: none” for purely internal changes (CI, tests, docs).';
	}
	if (!isArabicReleaseNote(ar) || /^<.*>$/.test(ar)) {
		return 'Add “Release note (ar): <Arabic>” to the PR body. Use Arabic text with no Latin letters, ASCII digits, or middle dots.';
	}
}
