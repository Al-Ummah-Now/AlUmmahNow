/** A small disk, encoded in windows, also when the container is stopped in the middle (fixtures/small-disk.ts). */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DISK, fits, missing, noneOpen, onDisk, prepare, ready, sameFiles, small, uploaded, wholeDisk } from './fixtures/small-disk';

prepare(() => wholeDisk('windows-local', DISK));

describe('an output larger than the disk, in windows', { timeout: 300_000 }, () => {
	fits('windows', 'windows-local', false);

	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		it(`${signal} in the middle of an upload: the next container finishes with the same files`, async (t) => {
			if (missing) return t.skip(missing);
			const id = `stop-${signal}`;
			const stopped = await onDisk(id, { quota: DISK, env: small, signal, stopAtPart: 5 });
			if (signal === 'SIGTERM') {
				assert.equal(stopped.last?.event.error, 'container_restarted', stopped.log);
				noneOpen(stopped);
				assert.ok(stopped.last!.multipart.aborted >= 1);
			}
			assert.ok(!existsSync(uploaded(id)), 'nothing unfinished is where viewers read');
			const resumed = await onDisk(id, { quota: DISK, env: small });
			ready(resumed);
			if (signal === 'SIGTERM') assert.match(resumed.log, /"msg":"window resumed"/);
			noneOpen(resumed);
			sameFiles(id, 'windows-local');
		});
	}
});
