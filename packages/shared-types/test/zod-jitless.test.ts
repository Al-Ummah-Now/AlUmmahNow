import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
// Any schema module: importing it must switch zod to jitless.
import { VideoChapterSchema } from '../src/schemas/chapter.ts';

const SRC = join(import.meta.dirname, '../src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe('zod runs jitless (CSP has no unsafe-eval)', () => {
  it('importing a shared-types schema turns jitless on', () => {
    assert.ok(VideoChapterSchema);
    assert.equal(z.config().jitless, true);
  });

  it('object parsing never calls the Function constructor', () => {
    const real = globalThis.Function;
    let calls = 0;
    const spy = new Proxy(real, {
      apply(t, self, args) { calls++; return Reflect.apply(t, self, args); },
      construct(t, args) { calls++; return Reflect.construct(t, args); },
    });
    globalThis.Function = spy;
    try {
      const schema = z.object({ a: z.string(), b: z.number().optional() });
      for (let i = 0; i < 5; i++) assert.deepEqual(schema.parse({ a: 'x', b: 1 }), { a: 'x', b: 1 });
    } finally {
      globalThis.Function = real;
    }
    assert.equal(calls, 0);
  });

  it('only src/zod.ts imports zod directly', () => {
    const direct = sources(SRC)
      .map((p) => relative(SRC, p))
      .filter((p) => p !== 'zod.ts')
      .filter((p) => /from\s+['"]zod(\/[^'"]*)?['"]/.test(readFileSync(join(SRC, p), 'utf8')));
    assert.deepEqual(direct, [], 'import { z } from ./zod.ts instead, so the jitless config always applies');
  });
});
