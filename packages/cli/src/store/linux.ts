/**
 * Linux Secret Service (GNOME Keyring, KWallet) through `secret-tool`, which reads the value from
 * stdin when storing.
 */
import type { Io } from '../io';
import { SERVICE, StoreError, type CredentialStore } from './index';

export function linuxStore(io: Io): CredentialStore {
	const attrs = (account: string) => ['service', SERVICE, 'account', account];
	return {
		name: 'Secret Service',
		async get(account) {
			const res = await io.run('secret-tool', ['lookup', ...attrs(account)]);
			if (res.code !== 0) {
				if (!res.stderr.trim()) return null;
				throw new StoreError('failed', `Secret Service read failed (${res.code})`);
			}
			return res.stdout.replace(/\n$/, '') || null;
		},
		async set(account, value) {
			const res = await io.run('secret-tool', ['store', '--label=Al Ummah Now (aun)', ...attrs(account)], value);
			if (res.code !== 0) throw new StoreError('failed', `Secret Service write failed (${res.code})`);
		},
		async delete(account) {
			const had = (await this.get(account)) !== null;
			const res = await io.run('secret-tool', ['clear', ...attrs(account)]);
			if (res.code !== 0 && had) throw new StoreError('failed', `Secret Service delete failed (${res.code})`);
			return had;
		},
	};
}
