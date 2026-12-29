/**
 * '@/i18n/dictionaries' for the server of a build (alias in next.config.ts).
 *
 * Next bundles the server in layers (server components, their client components, route handlers), and
 * each layer, and each group of routes, had its own copy of the texts: four copies made the Worker
 * too big to upload. Here they are loaded once, by `register()` in src/instrumentation.ts, and every
 * layer reads that copy. globalThis is the one place the layers share.
 *
 * Read them inside a function, never while a module loads: `next build` loads the modules without them.
 */
import type { Locale } from './config';
import type { Messages } from './messages/en';

type Dictionaries = Readonly<Record<Locale, Messages>>;

const KEY = Symbol.for('al-ummah.admin.dictionaries');
// tenant-safe: the app's own texts, the same for every brand
const shared = globalThis as { [KEY]?: Dictionaries };

/** Called once, before the first request. */
export function provideDictionaries(loaded: Dictionaries): void {
  shared[KEY] = loaded;
}

function loaded(): Dictionaries {
  const found = shared[KEY];
  if (!found) throw new Error('The admin texts are not loaded: register() in src/instrumentation.ts provides them before the first request');
  return found;
}

export const dictionaries: Dictionaries = {
  get en() {
    return loaded().en;
  },
  get ar() {
    return loaded().ar;
  },
};
