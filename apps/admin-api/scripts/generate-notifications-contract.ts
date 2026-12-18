import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error The shared generator is plain JavaScript.
import { generate } from '../../../packages/api-client/scripts/generate.mjs';
import { adminNotificationContract } from '../src/routers/admin-notifications.openapi';
// @ts-expect-error The audio contract generator is plain JavaScript.
import "./generate-import-audio-contract.mjs";

const schemaPath = 'apps/admin-api/openapi/notifications.json';
const clientPath = 'apps/admin-web/src/lib/api/admin-notifications.generated.ts';
const root = resolve(__dirname, '../../..');
const command = 'pnpm --filter @al-ummah/admin-api openapi:generate';
const contract = adminNotificationContract();
for (const [path, content] of [
  [schemaPath, JSON.stringify(contract, null, 2) + '\n'],
  [clientPath, generate(contract, schemaPath, command)],
]) {
  if (process.argv.includes('--check')) {
    if (readFileSync(resolve(root, path), 'utf8') !== content) throw new Error(`${path} is stale. Run ${command}`);
  } else {
    writeFileSync(resolve(root, path), content);
  }
}
