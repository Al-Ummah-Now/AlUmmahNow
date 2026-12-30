/**
 * Settings of the validation library, for browsers and Workers alike. Every module that builds a schema starts with
 *
 *   import './zod-setup.ts';
 *   import * as z from 'zod';
 *
 * in this order, so the setting is there before any schema is built or parsed (test/zod-imports.test.ts).
 *
 * jitless: zod v4 speeds up object parsing by compiling parsers with `new Function`, and before
 * that it probes `Function("")`. Our CSP has no 'unsafe-eval' (and must not get it), so the probe
 * is blocked; the throw is caught, but Firefox still logs a CSP violation on every page that
 * parses an object schema (anonymous-console.spec.ts). Jitless parsing gives the same results
 * without the probe. Cloudflare Workers already skip the JIT, so the API is unaffected.
 *
 * It exports nothing on purpose. Handing `z` on from here made every bundler keep the whole library, with its
 * messages in more than 60 languages: 88 KB instead of 34 KB (gzipped) in a browser for one small schema.
 */
import { config } from 'zod';

config({ jitless: true });
