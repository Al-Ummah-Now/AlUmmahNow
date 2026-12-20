/** Writes brands.json from the registry; `--check` fails when the committed file is out of date. */
import { readFileSync, writeFileSync } from 'node:fs';
import { brandsFile } from '../src/brands-file.ts';

const path = new URL('../brands.json', import.meta.url);
const text = `${JSON.stringify(brandsFile(), null, 2)}\n`;

if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== text) {
    console.error('packages/tenancy/brands.json is out of date. Run `pnpm --filter @al-ummah/tenancy generate` and commit it.');
    process.exit(1);
  }
} else {
  writeFileSync(path, text);
}
