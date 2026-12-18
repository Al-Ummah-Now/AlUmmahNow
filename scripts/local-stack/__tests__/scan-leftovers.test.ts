import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanLeftovers } from '../scan-leftovers.ts';

function fakePrepared(config: { r2?: string[]; kv?: string[] }) {
  return [
    {
      name: 'api-videos',
      worker: { app: 'videos' },
      local: {
        config: {
          r2_buckets: (config.r2 ?? []).map((name) => ({ binding: name, bucket_name: name })),
          kv_namespaces: (config.kv ?? []).map((name) => ({ binding: name, id: name })),
        },
        secrets: [],
      },
    },
  ] as never;
}

describe('scanLeftovers (#1520)', () => {
  it('retries transient SQLITE_BUSY on R2 and KV reads and finds leftovers', async () => {
    let r2ListCalls = 0;
    let r2GetCalls = 0;
    let kvListCalls = 0;
    let kvGetCalls = 0;
    const mf = {
      async getR2Bucket() {
        return {
          async list() {
            if (++r2ListCalls === 1) throw new Error('SQLITE_BUSY: database is locked');
            return { objects: [{ key: 'obj-1', size: 16 }], truncated: false };
          },
          async get() {
            if (++r2GetCalls === 1) throw new Error('SQLITE_BUSY: database is locked');
            return { text: async () => 'contains marker-abc' };
          },
          async head() {
            return { key: 'obj-1', size: 16 };
          },
        };
      },
      async getKVNamespace() {
        return {
          async list() {
            if (++kvListCalls === 1) throw new Error('SQLITE_BUSY: database is locked');
            return { keys: [{ name: 'k1' }], list_complete: true };
          },
          async get() {
            if (++kvGetCalls === 1) throw new Error('SQLITE_BUSY: database is locked');
            return 'kv marker-abc';
          },
        };
      },
    } as never;

    const result = await scanLeftovers(mf, fakePrepared({ r2: ['VIDEOS'], kv: ['SESSIONS'] }), 'marker-abc');
    assert.equal(r2ListCalls, 2);
    assert.equal(r2GetCalls, 2);
    assert.equal(kvListCalls, 2);
    assert.equal(kvGetCalls, 2);
    assert.deepEqual(
      result.hits.map((h) => [h.store, h.location]),
      [
        ['r2:VIDEOS', 'obj-1'],
        ['kv:SESSIONS', 'k1'],
      ],
    );
  });

  it('skips an R2 object or KV key only when the disappearance check resolves to null', async () => {
    const mf = {
      async getR2Bucket() {
        return {
          async list() {
            return { objects: [{ key: 'unlinked-blob', size: 16 }], truncated: false };
          },
          async get() {
            throw new Error('ENOENT: no such file or directory');
          },
          async head() {
            return null;
          },
        };
      },
      async getKVNamespace() {
        return {
          async list() {
            return { keys: [{ name: 'deleted-key' }], list_complete: true };
          },
          async get() {
            return null;
          },
        };
      },
    } as never;

    const result = await scanLeftovers(mf, fakePrepared({ r2: ['VIDEOS'], kv: ['SESSIONS'] }), 'marker-abc');
    assert.deepEqual(result.hits, []);
  });

  it('propagates real R2 errors instead of coercing head() failures to missing', async () => {
    const mf = {
      async getR2Bucket() {
        return {
          async list() {
            return { objects: [{ key: 'leaked-obj', size: 16 }], truncated: false };
          },
          async get() {
            throw new Error('EIO: disk read failed');
          },
          async head() {
            throw new Error('EIO: disk head failed');
          },
        };
      },
    } as never;

    await assert.rejects(
      () => scanLeftovers(mf, fakePrepared({ r2: ['VIDEOS'] }), 'marker-abc'),
      /EIO: disk head failed/,
    );
  });

  it('propagates real KV errors instead of silently skipping the key', async () => {
    const mf = {
      async getKVNamespace() {
        return {
          async list() {
            return { keys: [{ name: 'leaked-key' }], list_complete: true };
          },
          async get() {
            throw new Error('EIO: kv storage unavailable');
          },
        };
      },
    } as never;

    await assert.rejects(
      () => scanLeftovers(mf, fakePrepared({ kv: ['SESSIONS'] }), 'marker-abc'),
      /EIO: kv storage unavailable/,
    );
  });
});
