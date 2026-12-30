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

  it('every module that uses zod imports zod-setup first, then `* as z`', () => {
    let found = 0;
    const wrong = sources(SRC).map((p) => relative(SRC, p)).filter((p) => p !== 'zod-setup.ts').filter((p) => {
      const text = readFileSync(join(SRC, p), 'utf8');
      const uses = [...text.matchAll(/^(?:import|export)\b.*['"][^'"]*\bzod\b[^'"]*['"]/gm)].map((m) => m[0]);
      if (!uses.length) return false;
      found++;
      return !(uses.length === 2 && /^import '(\.\.?\/)+zod-setup(\.ts)?'$/.test(uses[0]!) && uses[1] === "import * as z from 'zod'");
    });
    assert.ok(found >= 10, `only ${found} modules found: did the pattern change?`);
    assert.deepEqual(wrong, [], "write `import './zod-setup.ts';`, then `import * as z from 'zod';`: the setting must always apply, and any other form makes browsers load all of zod (src/zod-setup.ts)");
  });
});
