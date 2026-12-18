/**
 * The headless fallback: <config dir>/credentials.enc (0600). Each entry is AES-256-GCM with the
 * account as associated data; the key is scrypt($AUN_KEYRING_PASSPHRASE, salt). The passphrase is
 * never written anywhere, so a copy of the file alone opens nothing.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../config';
import type { Io } from '../io';
import { StoreError, type CredentialStore } from './index';

interface Sealed {
	iv: string;
	data: string;
	tag: string;
}

interface CredentialsFile {
	version: 1;
	/** scrypt salt, base64 */
	salt: string;
	entries: Record<string, Sealed>;
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => scrypt(passphrase, salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key))));
}

export function seal(key: Buffer, account: string, value: string): Sealed {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(Buffer.from(account, 'utf8'));
	const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
	return { iv: iv.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export function open(key: Buffer, account: string, sealed: Sealed): string {
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
		decipher.setAAD(Buffer.from(account, 'utf8'));
		decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
		return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
	} catch {
		throw new StoreError('wrong_passphrase', 'credentials.enc could not be opened with AUN_KEYRING_PASSPHRASE');
	}
}

export function fileStore(io: Pick<Io, 'env' | 'platform' | 'homedir'>, passphrase: string): CredentialStore {
	const path = join(configDir(io), 'credentials.enc');
	let keyFor: { salt: string; key: Buffer } | null = null;

	const load = async (): Promise<CredentialsFile> => {
		try {
			const parsed = JSON.parse(await readFile(path, 'utf8')) as CredentialsFile;
			if (parsed.version === 1 && typeof parsed.salt === 'string' && parsed.entries) return parsed;
		} catch {
			// Missing or unreadable: start empty (a corrupt file is replaced on the next write)
		}
		return { version: 1, salt: randomBytes(16).toString('base64'), entries: {} };
	};
	const key = async (file: CredentialsFile) => {
		if (keyFor?.salt !== file.salt) keyFor = { salt: file.salt, key: await deriveKey(passphrase, Buffer.from(file.salt, 'base64')) };
		return keyFor.key;
	};
	const save = async (file: CredentialsFile) => {
		await mkdir(configDir(io), { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.tmp`;
		await writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
		await rename(tmp, path);
	};

	return {
		name: 'encrypted file',
		async get(account) {
			const file = await load();
			const sealed = file.entries[account];
			return sealed ? open(await key(file), account, sealed) : null;
		},
		async set(account, value) {
			const file = await load();
			const k = await key(file);
			// A wrong passphrase must not silently re-encrypt over entries it cannot open
			const other = Object.entries(file.entries).find(([name]) => name !== account);
			if (other) open(k, other[0], other[1]);
			file.entries[account] = seal(k, account, value);
			await save(file);
		},
		async delete(account) {
			const file = await load();
			if (!file.entries[account]) return false;
			delete file.entries[account];
			await save(file);
			return true;
		},
	};
}
