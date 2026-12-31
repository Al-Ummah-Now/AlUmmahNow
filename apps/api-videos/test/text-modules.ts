/**
 * Lets Node read a .txt import the way the Worker does (its default export is the text). helpers.ts loads it; a
 * spec without the helpers that looks up a prayer city (src/lib/prayer/cities.ts) imports it itself.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

registerHooks({
	load(url, context, nextLoad) {
		if (!url.split('?')[0].endsWith('.txt')) return nextLoad(url, context);
		return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(fileURLToPath(url.split('?')[0]), 'utf8'))};` };
	},
});
