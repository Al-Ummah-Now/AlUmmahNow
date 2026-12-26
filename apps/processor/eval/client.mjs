/** Asks the models for the eval, counts every call and its cost, and stops at the limits. */
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, '../../..');
/** esbuild, sharp and zod: the repository's, or those the workflow installed */
export const modules = process.env.EVAL_MODULES || join(root, 'node_modules');
export const load = (name) => createRequire(import.meta.url)(join(modules, name));
export const say = (line = '') => process.stdout.write(`${line}\n`);
export const option = (name, fallback) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback);
export const live = process.argv.includes('--live');

/** No run may ask for more, whatever it is given */
const MOST = { calls: 3500, usd: 1 };

/** Only by hand: on a person's machine, or in the "Review eval" workflow started by hand and not run again. */
export function assertAllowed(env = process.env) {
  if (env.E2E_ENV || env.NODE_ENV === 'test') throw new Error('The eval never runs in tests');
  if (!env.CI) return;
  if (env.GITHUB_WORKFLOW !== 'Review eval' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_RUN_ATTEMPT !== '1') throw new Error('The eval runs in CI only from its own workflow, started by hand');
  // The checks refuse a real model wherever this is set; the lines above are what allows it here
  delete env.CI;
}

export function limits() {
  const calls = Number(option('max-calls', live ? NaN : Infinity));
  const usd = Number(option('max-usd', live ? NaN : Infinity));
  if (live && !(calls > 0 && usd > 0)) throw new Error('--live needs --max-calls and --max-usd');
  if (live && (calls > MOST.calls || usd > MOST.usd)) throw new Error(`At most ${MOST.calls} calls and $${MOST.usd} in one run`);
  return { calls, usd };
}

/** $ per million tokens, in and out (src/moderation/pricing.ts); speech by the second */
const PRICES = {
  '@cf/cloudflare/clef-flash': [0.038, 0],
  '@cf/google/gemma-4-26b-a4b-it': [0.1, 0.3],
  '@cf/meta/llama-guard-3-8b': [0.484, 0.03],
  '@cf/openai/whisper-large-v3-turbo': [8.55, 0],
};
const PICTURE_TOKENS = { '@cf/cloudflare/clef-flash': 1000, '@cf/google/gemma-4-26b-a4b-it': 1100 };
/** The chunks are MP3 at 32 kbit/s */
const AUDIO_BYTES_PER_SECOND = 4000;

export const messagesOf = (input) => (input.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : m.content.filter((c) => c.type === 'text').map((c) => c.text).join('')));
export const picturesIn = (input) => input.images?.length ?? (input.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === 'image_url') : [])).length;
/** Latin at 4 characters a token, Arabic at 2: more than either takes */
const tokensOf = (text) => Math.ceil([...text].reduce((sum, ch) => sum + (ch > '\u02ff' ? 0.5 : 0.25), 0));
export const expectedIn = (model, input) =>
  input.audio ? Math.ceil((input.audio.length * 0.75) / AUDIO_BYTES_PER_SECOND) : tokensOf(messagesOf(input).join('') + JSON.stringify(input.questions ?? '')) + picturesIn(input) * (PICTURE_TOKENS[model] ?? 0);

function priceOf(model, tokensIn, tokensOut) {
  if (!PRICES[model]) throw new Error(`No price for ${model}`);
  return (tokensIn * PRICES[model][0] + tokensOut * PRICES[model][1]) / 1e6;
}
export const usd = (n) => `$${n.toFixed(4)}`;
export const totalLine = (t) => `${t.calls} calls, ${usd(t.usd)} (${Object.entries(t.byModel).map(([m, v]) => `${m.split('/').pop()} ${v.calls}, ${usd(v.usd)}`).join('; ')})`;

/** Counts every call and what it costs; `answer` is where the answer comes from. */
export function counted(answer, max = limits()) {
  const total = { calls: 0, usd: 0, byModel: {}, stopped: false };
  let reserved = 0;
  const ai = (tag) => ({
    run: async (model, input) => {
      const most = priceOf(model, expectedIn(model, input), input.max_completion_tokens ?? input.max_tokens ?? 0);
      if (total.calls + 1 > max.calls || total.usd + reserved + most > max.usd) {
        total.stopped = true;
        // "invalid": the checks do not try such an error again
        throw new Error('invalid: the eval reached its limit');
      }
      total.calls += 1;
      reserved += most;
      try {
        const result = await answer(model, input, tag);
        const u = input.audio ? {} : (result?.usage ?? {});
        const cost = priceOf(model, u.prompt_tokens ?? u.input_tokens ?? expectedIn(model, input), u.completion_tokens ?? u.output_tokens ?? 0);
        total.usd += cost;
        const m = (total.byModel[model] ??= { calls: 0, usd: 0 });
        m.calls += 1;
        m.usd += cost;
        return result;
      } finally {
        reserved -= most;
      }
    },
  });
  return { ai, total };
}

/** The real answer. `log`: where it is kept; `secret`: what must not be kept, by its tag. */
export function asking({ log, secret = () => false } = {}) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed');
  return async (model, input, tag) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(170_000),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success !== false) {
        const result = body?.result ?? body;
        if (log && !secret(tag)) appendFileSync(log, `${JSON.stringify({ tag, model, user: messagesOf(input).at(-1), result })}\n`);
        return result;
      }
      // Refused for the rate or before it was looked at: not an answer, and not paid for
      if (res.status === 429 && attempt < 5) await new Promise((r) => setTimeout(r, 3000 * 2 ** attempt));
      else throw new Error(`${model}: ${res.status} ${JSON.stringify(body?.errors ?? '').slice(0, 200)}`);
    }
  };
}
