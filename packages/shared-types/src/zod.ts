/**
 * The one place shared-types gets `z` from. Every schema module imports `{ z } from './zod.ts'`
 * (never from 'zod' directly) so this config runs before any schema is built or parsed.
 *
 * jitless: zod v4 speeds up object parsing by compiling parsers with `new Function`, and before
 * that it probes `Function("")`. Our CSP has no 'unsafe-eval' (and must not get it), so the probe
 * is blocked; the throw is caught, but Firefox still logs a CSP violation on every page that
 * parses an object schema (anonymous-console.spec.ts). Jitless parsing gives the same results
 * without the probe. Cloudflare Workers already skip the JIT, so the API is unaffected.
 */
import { z } from 'zod';

z.config({ jitless: true });

export { z };
