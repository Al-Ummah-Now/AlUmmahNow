import type { Released } from './promote.ts';

export type Product = 'site' | 'admin';
type Copy = { en: string; ar: string };
type Kind = 'new' | 'improved' | 'fixed' | 'security';
type Pull = { number: number; title: string; body: string; files: string[]; security?: boolean };
const base = 'https://github.com/Al-Ummah-Now/AlUmmahNow';

function areas(path: string): { product: Product; area: string }[] {
	const area = path.split('/')[1];
	if (path.startsWith('apps/')) {
		return [{ product: area.startsWith('admin-') ? 'admin' : 'site', area }];
	}
	return [{ product: 'site', area: 'shared' }, { product: 'admin', area: 'shared' }];
}

const fallback: Record<Kind, Copy> = {
	new: { en: 'New features are available.', ar: 'تتوفر مزايا جديدة.' },
	improved: { en: 'This update includes improvements.', ar: 'يتضمن هذا التحديث تحسينات.' },
	fixed: { en: 'This update fixes issues.', ar: 'يعالج هذا التحديث بعض المشكلات.' },
	security: { en: 'Security fix', ar: 'إصلاح أمني' },
};

function highlight(pull: Pull) {
	const kind: Kind = pull.security ? 'security' : /^feat\b/i.test(pull.title) ? 'new' : /^fix\b/i.test(pull.title) ? 'fixed' : 'improved';
	if (kind === 'security') return { ...fallback.security, kind };
	const en = pull.body.match(/^Release note(?: \(en\))?:\s*(.+)$/im)?.[1] ?? pull.title.replace(/^\w+(?:\([^)]*\))?!?:\s*/, '');
	const ar = pull.body.match(/^Release note \(ar\):\s*(.+)$/im)?.[1];
	return { en: en.replace(/\s*\(#\d+\)|#\d+/g, '').trim() || fallback[kind].en, ar: ar && !/[A-Za-z0-9·]/.test(ar) ? ar.trim() : fallback[kind].ar, kind };
}

export function buildReleaseNotes(input: {
	tag: string;
	previousTag: string | null;
	publishedAt: string;
	pulls: Pull[];
	migrations: string[];
	deployed: Released[];
}) {
	const products = (['site', 'admin'] as const).map((product) => {
		const technical = [];
		const highlights = [];
		for (const pull of input.pulls) {
			const matches = [...new Set(pull.files.flatMap(areas).filter((entry) => entry.product === product).map((entry) => entry.area))];
			if (!matches.length) continue;
			technical.push({ pr: pull.number, title: pull.security ? fallback.security.en : pull.title, url: `${base}/pull/${pull.number}`, area: matches.join(', ') });
			highlights.push(highlight(pull));
		}
		const summary = highlights.find((item) => item.kind !== 'security') ?? highlights[0] ?? {
			en: 'This release has no listed changes for this product.',
			ar: 'لا توجد تغييرات مدرجة لهذا المنتج في هذا الإصدار.',
		};
		return {
			product, summary: { en: summary.en, ar: summary.ar },
			highlights: highlights.filter((item, index) => highlights.findIndex((other) => other.en === item.en && other.ar === item.ar) === index),
			technical,
			migrations: input.migrations.filter((path) => areas(path).some((entry) => entry.product === product)),
			deployed: input.deployed.filter((entry) => areas(`apps/${entry.app}/`).some((area) => area.product === product))
				.map(({ app, worker, candidate }) => ({ app, worker, version: candidate })),
		};
	});
	return {
		schema: 1 as const, repo: 'AlUmmahNow', tag: input.tag, publishedAt: input.publishedAt,
		previousTag: input.previousTag,
		compareUrl: input.previousTag ? `${base}/compare/${input.previousTag}...${input.tag}` : `${base}/tree/${input.tag}`,
		products,
	};
}

export type ReleaseNotes = ReturnType<typeof buildReleaseNotes> & {
	status?: 'live' | 'rolled-back' | 'superseded';
	rollbackUrl?: string;
	rollbackReason?: string;
};

const md = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character] ?? character).replace(/[[\]()`*_@]/g, '\\$&');

export function renderReleaseNotes(notes: ReleaseNotes): string {
	const lines = [
		notes.status === 'rolled-back' ? '**Rolled back**' : notes.status === 'superseded' ? '**Superseded**' : '**Live**',
	];
	if (notes.rollbackReason) lines.push('', `Reason (English): ${md(notes.rollbackReason)}`);
	if (notes.rollbackUrl) lines.push('', `[Rollback run](${notes.rollbackUrl})`);
	lines.push('', `[Compare changes](${notes.compareUrl})`);
	for (const product of notes.products) {
		lines.push('', product.product === 'site' ? '## Site' : '## Admin', '', md(product.summary.en), '', md(product.summary.ar), '');
		for (const item of product.highlights) lines.push(`- ${md(item.en)} / ${md(item.ar)}`);
		lines.push('', '### Technical details', '');
		for (const item of product.technical) lines.push(`- [#${item.pr}](${item.url}) ${md(item.title)} (${md(item.area)})`);
		for (const migration of product.migrations) lines.push(`- Migration: ${md(migration)}`);
		for (const item of product.deployed) lines.push(`- Deployed ${md(item.worker)}: ${md(item.version)}`);
	}
	return lines.join('\n') + '\n';
}
