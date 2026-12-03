import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { configDir } from '../src/config';
import { accountFor, openStore, SERVICE, StoreError } from '../src/store/index';
import { fileStore } from '../src/store/file';
import { macosStore } from '../src/store/macos';
import { windowsScript } from '../src/store/windows';
import { fakeIo } from './helpers';

describe('encrypted file store', () => {
	it('keeps values encrypted at 0600 and reads them back', async () => {
		const io = fakeIo({});
		const store = fileStore(io, 'pass one');
		await store.set(accountFor('default', 'api'), '{"secret":"value-123"}');
		assert.equal(await store.get(accountFor('default', 'api')), '{"secret":"value-123"}');
		const path = join(configDir(io), 'credentials.enc');
		const raw = await readFile(path, 'utf8');
		assert.ok(!raw.includes('value-123'));
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		assert.equal(await store.delete(accountFor('default', 'api')), true);
		assert.equal(await store.get(accountFor('default', 'api')), null);
	});

	it('a wrong passphrase opens nothing and overwrites nothing', async () => {
		const io = fakeIo({});
		await fileStore(io, 'right').set('aun:default:api', 'kept');
		const wrong = fileStore(io, 'wrong');
		await assert.rejects(wrong.get('aun:default:api'), (e: unknown) => e instanceof StoreError && e.kind === 'wrong_passphrase');
		await assert.rejects(wrong.set('aun:default:mcp', 'x'), (e: unknown) => e instanceof StoreError && e.kind === 'wrong_passphrase');
		assert.equal(await fileStore(io, 'right').get('aun:default:api'), 'kept');
	});

	it('an entry moved to another account does not open (account is bound in)', async () => {
		const io = fakeIo({});
		const store = fileStore(io, 'p');
		await store.set('aun:a:api', 'v');
		const path = join(configDir(io), 'credentials.enc');
		const file = JSON.parse(await readFile(path, 'utf8'));
		file.entries['aun:b:api'] = file.entries['aun:a:api'];
		await (await import('node:fs/promises')).writeFile(path, JSON.stringify(file));
		await assert.rejects(store.get('aun:b:api'), StoreError);
	});
});

describe('openStore', () => {
	it('with no keychain and no passphrase it refuses (never a key file beside the credentials)', async () => {
		const io = fakeIo({ env: { AUN_CREDENTIAL_STORE: '', AUN_KEYRING_PASSPHRASE: '' } });
		await assert.rejects(openStore(io), (e: unknown) => e instanceof StoreError && e.kind === 'unavailable');
	});
});

describe('macOS Keychain', () => {
	it('writes through stdin, never in arguments', async () => {
		let saved = '';
		const io = fakeIo({
			run: (_command, args, input) => {
				if (args[0] === '-i') {
					saved = /-w (\S+)/.exec(input ?? '')?.[1] ?? '';
					return { code: 0, stdout: '', stderr: '' };
				}
				if (args[0] === 'find-generic-password') return saved ? { code: 0, stdout: `${saved}\n`, stderr: '' } : { code: 44, stdout: '', stderr: '' };
				return { code: 0, stdout: '', stderr: '' };
			},
		});
		const store = macosStore(io);
		await store.set('aun:default:api', 'token-value');
		assert.equal(await store.get('aun:default:api'), 'token-value');
		for (const r of io.runs) assert.ok(!r.args.join(' ').includes(Buffer.from('token-value').toString('base64')));
		assert.ok(io.runs.some((r) => r.args.includes(SERVICE)));
	});
});

describe('Windows Credential Manager script', () => {
	it('refuses targets or values that could break out of the quotes', () => {
		assert.throws(() => windowsScript('read', "aun:x'; Remove-Item"), StoreError);
		assert.throws(() => windowsScript('write', 'aun:default:api', "abc'"), StoreError);
		assert.match(windowsScript('read', 'alummahnow-aun:aun:default:api'), /\[AunCred\]::Read\('alummahnow-aun:aun:default:api'\)/);
	});
});
