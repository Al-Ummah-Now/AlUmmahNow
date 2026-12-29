/**
 * `aun videos upload`: the same resumable upload Studio does (apps/web lib/upload). Initiate sends
 * a file fingerprint (name, size, mtime, SHA-256 of the first and last MiB); when the same person
 * uploads the same file to the same channel again, the API answers with the unfinished upload
 * (`reused`, `tusUploadId`), so running the command again resumes it from the stored offset.
 * Bytes go through the API's TUS proxy (POST /api/videos/tus, then PATCH chunks of the size
 * initiate allows), and /complete starts processing.
 */
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { Context } from '../context';

export const TUS_VERSION = '1.0.0';
export const FINGERPRINT_EDGE_BYTES = 1024 * 1024;
const MAX_ATTEMPTS = 5;

/** The video types Studio accepts (wiki upload formats). */
export const VIDEO_TYPES: Readonly<Record<string, string>> = {
	'.mp4': 'video/mp4',
	'.m4v': 'video/x-m4v',
	'.mov': 'video/quicktime',
	'.webm': 'video/webm',
	'.mkv': 'video/x-matroska',
	'.avi': 'video/x-msvideo',
};

export function videoTypeOf(file: string): string | null {
	return VIDEO_TYPES[extname(file).toLowerCase()] ?? null;
}

export interface LocalFile {
	path: string;
	name: string;
	size: number;
	lastModified: number;
	type: string;
}

export interface Fingerprint {
	name: string;
	size: number;
	lastModified: number;
	hash: string;
}

export async function localFile(path: string): Promise<LocalFile> {
	const info = await stat(path);
	if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
	const type = videoTypeOf(path);
	if (!type) throw Object.assign(new Error('unsupported type'), { code: 'ETYPE' });
	return { path, name: basename(path), size: info.size, lastModified: Math.floor(info.mtimeMs), type };
}

export async function readRange(path: string, start: number, length: number): Promise<Buffer> {
	const handle = await open(path, 'r');
	try {
		const buffer = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return read === length ? buffer : buffer.subarray(0, read);
	} finally {
		await handle.close();
	}
}

/** The fingerprint Studio computes (apps/web lib/upload/fingerprint.ts), so both resume each other's uploads. */
export async function fingerprintOf(file: LocalFile): Promise<Fingerprint> {
	const edge = FINGERPRINT_EDGE_BYTES;
	const hash = createHash('sha256');
	if (file.size <= 2 * edge) hash.update(await readRange(file.path, 0, file.size));
	else {
		hash.update(await readRange(file.path, 0, edge));
		hash.update(await readRange(file.path, file.size - edge, edge));
	}
	return { name: file.name, size: file.size, lastModified: file.lastModified, hash: hash.digest('hex') };
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

export interface UploadGrant {
	videoId: string;
	tusSessionId: string;
	chunkSize: number;
	tusUploadId?: string;
	/** The file name and the SHA-256 of the first and last MiB that upload was sent with, when known */
	tusUploadFileName?: string;
	tusUploadFileHash?: string;
}

export interface TransferHooks {
	progress(done: number, total: number): void;
	resumed(done: number, total: number): void;
}

export class TransferError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'TransferError';
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The video keeps its last upload, which may be of another file: going on in it would make one video
 * of two. The hash decides, else the name; an upload of an older server names neither, and there the
 * fingerprint that found the video vouches for it (the same rule as apps/web lib/upload/same-upload.ts).
 */
function isUploadOf(grant: UploadGrant, file: LocalFile, hash: string): boolean {
	if (grant.tusUploadFileHash) return grant.tusUploadFileHash === hash;
	return !grant.tusUploadFileName || grant.tusUploadFileName.normalize('NFC') === file.name.normalize('NFC');
}

/**
 * Sends the file's bytes for a granted upload: resumes an existing TUS upload when the grant names
 * one of this file (HEAD for the offset), else creates it; then PATCHes from the offset to the end.
 */
export async function transfer(ctx: Context, file: LocalFile, hash: string, grant: UploadGrant, channelId: string, hooks: TransferHooks): Promise<void> {
	const endpoint = new URL('/api/videos/tus', ctx.envApi()).toString();
	const fetchWith = async (url: string, init: RequestInit): Promise<Response> => {
		const headers = { ...(await ctx.authHeaders(channelId)), 'Tus-Resumable': TUS_VERSION, ...(init.headers as Record<string, string>) };
		return ctx.io.fetch(url, { ...init, headers });
	};

	const offsetAt = async (url: string): Promise<number | null> => {
		const res = await fetchWith(url, { method: 'HEAD', headers: {} });
		if (res.status === 404 || res.status === 410) return null;
		if (!res.ok) throw new TransferError(res.status, `HEAD ${res.status}`);
		const offset = Number(res.headers.get('Upload-Offset'));
		return Number.isFinite(offset) && offset >= 0 ? offset : 0;
	};

	let url: string | null = grant.tusUploadId && isUploadOf(grant, file, hash) ? `${endpoint}/${grant.tusUploadId}` : null;
	let offset = 0;
	if (url) {
		const found = await offsetAt(url);
		if (found === null) url = null;
		else {
			offset = found;
			if (offset > 0) hooks.resumed(offset, file.size);
		}
	}
	if (!url) {
		const res = await fetchWith(endpoint, {
			method: 'POST',
			headers: {
				'Upload-Length': String(file.size),
				'Upload-Metadata': `tusSessionId ${b64(grant.tusSessionId)},filename ${b64(file.name)},filetype ${b64(file.type)},filehash ${b64(hash)}`,
			},
		});
		const location = res.headers.get('Location');
		if (res.status !== 201 || !location) throw new TransferError(res.status, await errorText(res));
		url = new URL(location, endpoint).toString();
	}

	const chunk = Math.max(256 * 1024, grant.chunkSize || 50 * 1024 * 1024);
	let failures = 0;
	while (offset < file.size) {
		const length = Math.min(chunk, file.size - offset);
		const body = await readRange(file.path, offset, length);
		let res: Response | null = null;
		try {
			res = await fetchWith(url, {
				method: 'PATCH',
				headers: { 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
				body: new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength) as Uint8Array<ArrayBuffer>,
			});
		} catch {
			res = null;
		}
		if (res && (res.status === 204 || res.status === 200)) {
			const next = Number(res.headers.get('Upload-Offset'));
			offset = Number.isFinite(next) && next > offset ? next : offset + length;
			failures = 0;
			hooks.progress(offset, file.size);
			continue;
		}
		if (res && res.status === 409) {
			// The server holds a different offset: continue from it
			const stored = Number(res.headers.get('Upload-Offset'));
			const at = Number.isFinite(stored) && res.headers.has('Upload-Offset') ? stored : await offsetAt(url);
			if (at === null) throw new TransferError(409, await errorText(res));
			offset = at;
			continue;
		}
		if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
			throw new TransferError(res.status, await errorText(res));
		}
		failures++;
		if (failures >= MAX_ATTEMPTS) throw new TransferError(res?.status ?? 0, res ? await errorText(res) : 'network');
		const retryAfter = Number(res?.headers.get('Retry-After'));
		await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (failures - 1));
		const at = await offsetAt(url).catch(() => offset);
		if (at === null) throw new TransferError(410, 'upload expired');
		offset = at;
	}
}

async function errorText(res: Response): Promise<string> {
	const body = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
	const text = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : '';
	return text || `HTTP ${res.status}`;
}
