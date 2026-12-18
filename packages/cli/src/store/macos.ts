/**
 * macOS Keychain through /usr/bin/security. Writes go through `security -i` (commands on stdin), so
 * the value never appears in a process's arguments. Values are stored base64 so they need no quoting.
 */
import type { Io } from '../io';
import { SERVICE, StoreError, type CredentialStore } from './index';

const NOT_FOUND = 44;

export function macosStore(io: Io): CredentialStore {
	return {
		name: 'macOS Keychain',
		async get(account) {
			const res = await io.run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w']);
			if (res.code === NOT_FOUND) return null;
			if (res.code !== 0) throw new StoreError('failed', `Keychain read failed (${res.code})`);
			return Buffer.from(res.stdout.trim(), 'base64').toString('utf8');
		},
		async set(account, value) {
			const encoded = Buffer.from(value, 'utf8').toString('base64');
			const res = await io.run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${account} -w ${encoded}\n`);
			// `security -i` exits 0 even when a command fails: read the value back
			const back = await this.get(account).catch(() => null);
			if (res.code !== 0 || back !== value) throw new StoreError('failed', `Keychain write failed (${res.code})`);
		},
		async delete(account) {
			const res = await io.run('security', ['delete-generic-password', '-s', SERVICE, '-a', account]);
			if (res.code === NOT_FOUND) return false;
			if (res.code !== 0) throw new StoreError('failed', `Keychain delete failed (${res.code})`);
			return true;
		},
	};
}
