/**
 * Pre-flight of a URL pull (wiki AUN-AGENTS §6.3): before a video is created for it, the link must
 * be a public HTTPS file we can read, of a known size and a video format we take. Bounded to a
 * few seconds; anything slower is `pull_timeout`.
 *
 *   - HTTPS only, at most 2,048 characters, no credentials, no IP literals, no internal names
 *     (link-preview checkUrl);
 *   - every host on the way (the link and each redirect, at most 3) resolves only to public
 *     addresses (DNS over HTTPS: a name pointing at a private network is refused);
 *   - the first KiB is read with a range request: its size (Content-Range, else Content-Length)
 *     and its magic bytes (MP4/MOV/M4V, WebM/MKV, AVI, WMV, FLV) decide.
 *
 * The transfer (pull.ts) repeats the address checks on every request it makes.
 */
import { checkUrl, PreviewError } from '../link-preview';

export const PULL_MAX_URL_LENGTH = 2048;
/** The largest file a pull takes (the import transfer's limit) */
export const PULL_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const PULL_PREFLIGHT_TIMEOUT_MS = 3000;
const MAX_REDIRECTS = 3;
const SNIFF_BYTES = 1024;
const DOH = 'https://cloudflare-dns.com/dns-query';

export type PullProblem = 'invalid_url' | 'pull_source_404' | 'pull_timeout' | 'pull_source_unreachable' | 'pull_source_too_large' | 'pull_source_bad_format';

export type PreflightResult = { ok: true; url: string; bytes: number; mimeType: string } | { ok: false; problem: PullProblem };

export interface PreflightDeps {
	fetch?: typeof fetch;
	/** The addresses a host resolves to (A and AAAA); DNS over HTTPS by default */
	resolve?: (host: string) => Promise<string[]>;
	maxBytes?: number;
	timeoutMs?: number;
}

class Refused extends Error {
	constructor(readonly problem: PullProblem) {
		super(problem);
	}
}

/** The eight numbers of an IPv6 address, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
	const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	const octets = v4 ? v4.slice(2).map(Number) : [];
	if (octets.some((v) => v > 255)) return null;
	const text = v4 ? `${v4[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}` : address;
	const halves = text.split('::');
	if (halves.length > 2) return null;
	const [head, tail] = halves.map((half) => (half ? half.split(':') : []));
	const missing = 8 - head!.length - (tail?.length ?? 0);
	if (tail ? missing < 1 : missing !== 0) return null;
	const groups = [...head!, ...Array<string>(missing).fill('0'), ...(tail ?? [])];
	return groups.every((v) => /^[0-9a-f]{1,4}$/.test(v)) ? groups.map((v) => parseInt(v, 16)) : null;
}

/** Private, loopback, link-local, shared, documentation, multicast and reserved addresses. */
export function isPrivateAddress(address: string): boolean {
	const a = address.trim().toLowerCase();
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
	if (v4) {
		const [x, y] = [Number(v4[1]), Number(v4[2])];
		return (
			x === 0 || x === 10 || x === 127 || x >= 224 ||
			(x === 100 && y >= 64 && y <= 127) ||
			(x === 169 && y === 254) ||
			(x === 172 && y >= 16 && y <= 31) ||
			(x === 192 && (y === 168 || y === 0)) ||
			(x === 198 && (y === 18 || y === 19 || y === 51)) ||
			(x === 203 && y === 0)
		);
	}
	if (!a.includes(':')) return true; // not an address: never trust it
	const g = ipv6Groups(a);
	if (!g) return true;
	// An IPv4 address in IPv6 form, however it is written
	if (g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff) return isPrivateAddress([g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.'));
	// Only 2000::/3 is given out for the public internet; in it, 6to4 and Teredo carry an IPv4 address, and 2001:db8 and 3fff::/20 are for documents
	return (g[0]! & 0xe000) !== 0x2000 || g[0] === 0x2002 || (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) || (g[0] === 0x3fff && g[1]! < 0x1000);
}

/**
 * A and AAAA answers through DNS over HTTPS (JSON). Throws when a lookup failed; with `onePart`, only when no lookup gave
 * an address: some name servers answer A and fail on AAAA.
 */
export async function resolveOverHttps(host: string, f: typeof fetch = fetch, signal?: AbortSignal, { onePart = false } = {}): Promise<string[]> {
	const lookups = await Promise.allSettled(
		['A', 'AAAA'].map(async (type) => {
			const res = await f(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal });
			if (!res.ok) throw new Error(`DNS answered ${res.status}`);
			const body = (await res.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
			if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS status ${body.Status}`);
			return (body.Answer ?? []).filter((r) => r.type === 1 || r.type === 28).map((r) => r.data);
		}),
	);
	const addresses = lookups.flatMap((lookup) => (lookup.status === 'fulfilled' ? lookup.value : []));
	const failed = lookups.find((lookup) => lookup.status === 'rejected');
	if (failed && !(onePart && addresses.length)) throw failed.reason;
	return addresses;
}

/** The checks on one URL of the chain: HTTPS, public by name and by address. */
async function checkHop(raw: string, resolve: (host: string) => Promise<string[]>): Promise<URL> {
	if (raw.length > PULL_MAX_URL_LENGTH) throw new Refused('invalid_url');
	let url: URL;
	try {
		url = checkUrl(raw);
	} catch (error) {
		throw new Refused(error instanceof PreviewError && error.code === 'bad_url' ? 'invalid_url' : 'pull_source_unreachable');
	}
	if (url.protocol !== 'https:') throw new Refused('invalid_url');
	const host = url.hostname.replace(/\.$/, '');
	// Raw IP literals: never a real video host
	if (/^[\d.]+$/.test(host) || host.includes(':')) throw new Refused('pull_source_unreachable');
	let addresses: string[];
	try {
		addresses = await resolve(host);
	} catch {
		throw new Refused('pull_source_unreachable');
	}
	if (!addresses.length || addresses.some(isPrivateAddress)) throw new Refused('pull_source_unreachable');
	return url;
}

/** For the transfer: each URL of a redirect chain must still be public HTTPS by name and by address. */
export function pullHopGuard(resolve: (host: string) => Promise<string[]>): (url: URL) => Promise<void> {
	return async (url) => {
		try {
			await checkHop(url.toString(), resolve);
		} catch (error) {
			throw new Error(error instanceof Refused ? `Pull refused: ${error.problem}` : 'Pull refused');
		}
	};
}

/** The video format of the first bytes, as the MIME type sent to initiate; null when it isn't one we take. */
export function sniffVideo(bytes: Uint8Array): string | null {
	const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
	if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
		const brand = ascii(8, 12);
		if (brand === 'qt  ') return 'video/quicktime';
		if (brand.startsWith('M4V')) return 'video/x-m4v';
		return 'video/mp4';
	}
	if (bytes.length >= 8 && ['moov', 'mdat', 'wide', 'free', 'skip'].includes(ascii(4, 8))) return 'video/quicktime';
	if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
		return ascii(0, Math.min(bytes.length, 64)).includes('webm') ? 'video/webm' : 'video/x-matroska';
	}
	if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return 'video/x-msvideo';
	const asf = [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11];
	if (bytes.length >= 8 && asf.every((b, i) => bytes[i] === b)) return 'video/x-ms-wmv';
	if (bytes.length >= 3 && ascii(0, 3) === 'FLV') return 'video/x-flv';
	return null;
}

async function readUpTo(res: Response, max: number): Promise<Uint8Array> {
	if (!res.body) return new Uint8Array();
	const reader = res.body.getReader();
	const out = new Uint8Array(max);
	let filled = 0;
	try {
		while (filled < max) {
			const { done, value } = await reader.read();
			if (done) break;
			const take = Math.min(value.byteLength, max - filled);
			out.set(value.subarray(0, take), filled);
			filled += take;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return out.subarray(0, filled);
}

/** Checks a pull link; never throws. */
export async function preflightPull(raw: string, deps: PreflightDeps = {}): Promise<PreflightResult> {
	const f = deps.fetch ?? fetch;
	const ctl = new AbortController();
	const resolve = deps.resolve ?? ((host: string) => resolveOverHttps(host, f, ctl.signal));
	const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? PULL_PREFLIGHT_TIMEOUT_MS);
	try {
		let url = await checkHop(raw.trim(), resolve);
		let res: Response | null = null;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			res = await f(url.toString(), { headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` }, redirect: 'manual', signal: ctl.signal });
			if (res.status < 300 || res.status >= 400) break;
			const location = res.headers.get('location');
			await res.body?.cancel().catch(() => undefined);
			if (!location || hop === MAX_REDIRECTS) throw new Refused('pull_source_unreachable');
			url = await checkHop(new URL(location, url).toString(), resolve);
			res = null;
		}
		if (!res) throw new Refused('pull_source_unreachable');
		if (res.status === 404 || res.status === 410) {
			await res.body?.cancel().catch(() => undefined);
			throw new Refused('pull_source_404');
		}
		if (res.status !== 200 && res.status !== 206) {
			await res.body?.cancel().catch(() => undefined);
			throw new Refused('pull_source_unreachable');
		}
		const range = res.status === 206 ? /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '') : null;
		const length = Number(res.headers.get('content-length') ?? '');
		const bytes = range ? Number(range[1]) : res.status === 200 && Number.isFinite(length) && length > 0 ? length : null;
		const head = await readUpTo(res, SNIFF_BYTES);
		const mimeType = sniffVideo(head);
		if (!mimeType || !bytes) throw new Refused('pull_source_bad_format');
		if (bytes > (deps.maxBytes ?? PULL_MAX_BYTES)) throw new Refused('pull_source_too_large');
		return { ok: true, url: url.toString(), bytes, mimeType };
	} catch (error) {
		// Out of time wins: a lookup or a read cut short is a timeout, whatever it threw
		if (ctl.signal.aborted) return { ok: false, problem: 'pull_timeout' };
		return { ok: false, problem: error instanceof Refused ? error.problem : 'pull_source_unreachable' };
	} finally {
		clearTimeout(timer);
	}
}
