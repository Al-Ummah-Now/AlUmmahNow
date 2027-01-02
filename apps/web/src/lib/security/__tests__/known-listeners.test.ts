/**
 * @jest-environment node
 *
 * The listeners of our Next.js patch that are not reported (KNOWN_UNLISTED_LISTENERS) are known by their source in the
 * production build. This builds the patched file with Next's own minifier and the settings of its build, and asks the
 * validator about each 'beforeunload' listener in it, so a change of the patch or of Next fails here and not in the log.
 */
import fs from 'fs';
import { BEFORE_UNLOAD } from '../allowlist';
import { EventListenerValidator } from '../EventListenerValidator';

const REGISTRATION = /addEventListener\("beforeunload",/g;

/** From `start`, the text up to where the brackets close, or up to the next comma or semicolon outside them. */
function expressionAt(code: string, start: number): string {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const char = code[i];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char) && depth-- === 0) return code.slice(start, i);
    else if (',;'.includes(char) && depth === 0) return code.slice(start, i);
  }
  throw new Error('The listener does not end');
}

async function builtListeners(): Promise<string[]> {
  const { minify, loadBindings } = jest.requireActual('next/dist/build/swc');
  await loadBindings();
  const source = fs.readFileSync(require.resolve('next/dist/client/components/render-tree.js'), 'utf8');
  // As webpack wraps a module; the settings are those of next/dist/build/webpack/plugins/minify-webpack-plugin
  const { code } = await minify(`modules.push({1:function(module,exports,require){${source}\n}})`, {
    compress: { inline: 2, global_defs: { 'process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE': false } },
    mangle: { reserved: ['AbortSignal'], disableCharFreq: false },
    module: 'unknown',
    output: { comments: false },
  });
  return Array.from((code as string).matchAll(REGISTRATION), match => {
    const listener = expressionAt(code, match.index + match[0].length);
    if (!/^[\w$]+$/.test(listener)) return listener;
    const assigned = code.lastIndexOf(`${listener}=()=>`, match.index);
    return expressionAt(code, assigned + listener.length + 1);
  });
}

describe("the 'beforeunload' listeners of the patched Next.js", () => {
  it('are the two we know, and neither is reported', async () => {
    const sources = await builtListeners();
    expect(sources).toHaveLength(2);
    for (const source of sources) {
      const listener = new Function(`return (${source})`)() as EventListener;
      expect({ source, ...new EventListenerValidator().validate(BEFORE_UNLOAD, listener) }).toEqual({ source, allowed: true, suspicious: [] });
    }
  }, 30_000);
});
