import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../../..');

/** Strips // line comments (not inside strings: the QA configs keep URLs in strings, not after //). */
const jsonc = (text: string) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'));

describe('QA deploy order (deploy.yml deploy-qa)', () => {
	it('deploys every Durable Object host before the Workers that bind its classes', () => {
		const apps = readdirSync(join(ROOT, 'apps')).filter((app) => existsSync(join(ROOT, 'apps', app, 'wrangler.qa.jsonc')));
		const configs = new Map(apps.map((app) => [app, jsonc(readFileSync(join(ROOT, 'apps', app, 'wrangler.qa.jsonc'), 'utf8'))]));
		const appOf = new Map([...configs].map(([app, config]) => [String(config.name), app]));
		const workflow = readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
		const job = workflow.match(/\n  deploy-qa:\n([\s\S]*?)\n  [a-z][\w-]*:\n/)?.[1];
		assert.ok(job, 'deploy-qa job');
		const position = (app: string) => job.search(new RegExp(`cd apps/${app}\\n\\s*(?:pnpm wrangler d1 [^\\n]*\\n\\s*)*(?:pnpm wrangler deploy|node --experimental-strip-types --no-warnings ../../scripts/release/deploy-discovery-writer\\.ts)`));
		const pairs: string[] = [];
		for (const [app, config] of configs) {
			for (const binding of (config.durable_objects?.bindings ?? []) as { class_name: string; script_name?: string }[]) {
				if (!binding.script_name || binding.script_name === config.name) continue;
				const host = appOf.get(binding.script_name);
				assert.ok(host, `${app} binds ${binding.class_name} in ${binding.script_name}, which no app's wrangler.qa.jsonc names`);
				assert.ok(position(host) >= 0 && position(app) >= 0, `deploy-qa deploys both ${host} and ${app}`);
				assert.ok(position(host) < position(app), `deploy-qa deploys ${host} (hosts ${binding.class_name}) before ${app}`);
				pairs.push(`${host} -> ${app}`);
			}
		}
		assert.ok(pairs.includes('websocket-server -> api-videos'), pairs.join(', '));
	});
});
