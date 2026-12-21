/**
 * Where sign-ins are kept (wiki AUN-AGENTS §4.4): the OS credential store (macOS Keychain, Linux
 * Secret Service, Windows Credential Manager), one entry per profile and resource
 * (`aun:<profile>:api`, `aun:<profile>:mcp`; `aun:<brand>.<profile>:api` for a brand other than Al Ummah Now). Without one (a headless server), an encrypted file,
 * <config dir>/credentials.enc (0600), whose key comes from $AUN_KEYRING_PASSPHRASE. With neither,
 * nothing is stored and sign-in fails: no key file ever sits beside the credentials.
 *
 * Secrets go to the helper programs on stdin, never in their arguments (other processes can read
 * those). AUN_CREDENTIAL_STORE=keychain|file picks one explicitly.
 */
import type { Io } from '../io';
import { fileStore } from './file';
import { linuxStore } from './linux';
import { macosStore } from './macos';
import { windowsStore } from './windows';

export interface CredentialStore {
	readonly name: string;
	get(account: string): Promise<string | null>;
	set(account: string, value: string): Promise<void>;
	/** True when there was something to delete */
	delete(account: string): Promise<boolean>;
}

/** Why a store could not be used; the message key says what the person can do. */
export class StoreError extends Error {
	constructor(
		readonly kind: 'unavailable' | 'wrong_passphrase' | 'failed',
		message: string,
	) {
		super(message);
		this.name = 'StoreError';
	}
}

export const SERVICE = 'alummahnow-aun';

/** `profile` is its profileKey. */
export function accountFor(profile: string, kind: 'api' | 'mcp'): string {
	return `aun:${profile}:${kind}`;
}

/** The OS keychain on this computer, if it has a usable one. */
export async function keychainFor(io: Io): Promise<CredentialStore | null> {
	if (io.platform === 'darwin') {
		const probe = await io.run('security', ['help']);
		return probe.code === 127 ? null : macosStore(io);
	}
	if (io.platform === 'win32') return windowsStore(io);
	if (io.platform === 'linux') {
		if (!io.env.DBUS_SESSION_BUS_ADDRESS) return null;
		const probe = await io.run('secret-tool', ['--version']);
		return probe.code === 127 ? null : linuxStore(io);
	}
	return null;
}

export async function openStore(io: Io): Promise<CredentialStore> {
	const pick = (io.env.AUN_CREDENTIAL_STORE ?? '').trim().toLowerCase();
	const passphrase = io.env.AUN_KEYRING_PASSPHRASE ?? '';
	if (pick === 'file') {
		if (!passphrase) throw new StoreError('unavailable', 'AUN_CREDENTIAL_STORE=file needs AUN_KEYRING_PASSPHRASE');
		return fileStore(io, passphrase);
	}
	const keychain = await keychainFor(io);
	if (keychain) return keychain;
	if (pick !== 'keychain' && passphrase) return fileStore(io, passphrase);
	throw new StoreError('unavailable', 'no keychain and no AUN_KEYRING_PASSPHRASE');
}
