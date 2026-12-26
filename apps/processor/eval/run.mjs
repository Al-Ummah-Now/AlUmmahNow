/**
 * Measures the checks on the test sets, before and after a change (README.md).
 *
 *   node eval/run.mjs --plan                                  counts the calls and what they cost; calls nothing
 *   node eval/run.mjs --live --max-calls N --max-usd X        asks the models; stops at either limit
 *
 * Options: --before <git ref> (origin/main), --out <dir>, --pictures <dir>, --private <file.jsonl>, --repeat <n> (after),
 * --only titles,comments,speech,pictures. Never in CI. The private set and all answers stay outside the repository.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const require = createRequire(import.meta.url);
const option = (name, fallback) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback);
const live = process.argv.includes('--live');
const say = (line = '') => process.stdout.write(`${line}\n`);

if (process.env.CI || process.env.E2E_ENV || process.env.NODE_ENV === 'test') throw new Error('The eval never runs in CI or tests');
const maxCalls = Number(option('max-calls', live ? NaN : Infinity));
const maxUsd = Number(option('max-usd', live ? NaN : Infinity));
if (live && !(maxCalls > 0 && maxUsd > 0)) throw new Error('--live needs --max-calls and --max-usd');

const out = resolve(option('out', join(tmpdir(), 'review-eval')));
mkdirSync(out, { recursive: true });
const repeat = Number(option('repeat', 1));
const beforeRef = option('before', 'origin/main');
const only = option('only', 'titles,comments,speech,pictures').split(',');

// --- The two versions -------------------------------------------------------------------------------------------------

/** Bundles the entry with the packages' sources of the same version. */
function bundle(base, entry, name) {
  const file = join(out, `${name}.cjs`);
  const packages = join(base, 'packages');
  require(join(root, 'node_modules/esbuild')).buildSync({
    entryPoints: [join(base, 'apps/processor/eval', entry)], outfile: file, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error',
    nodePaths: [join(root, 'node_modules')], external: ['node:*', 'cloudflare:*'], logOverride: { 'empty-import-meta': 'silent' },
    alias: Object.fromEntries(['logger', 'shared-types', 'tenancy'].map((p) => [`@al-ummah/${p}`, join(packages, p, 'src')])),
  });
  return { ...require(file), migrations: join(base, 'apps/admin-api/migrations') };
}
function older() {
  // A folder for each commit: nothing of another version is ever in it
  const base = join(out, `before-${execFileSync('git', ['rev-parse', beforeRef], { cwd: root }).toString().trim()}`);
  mkdirSync(join(base, 'apps/processor/eval'), { recursive: true });
  const tar = execFileSync('git', ['archive', beforeRef, 'apps/processor/src', 'apps/admin-api/migrations', 'packages/logger', 'packages/shared-types', 'packages/tenancy'], { cwd: root, maxBuffer: 1 << 28 });
  execFileSync('tar', ['-x', '-C', base], { input: tar });
  for (const f of ['common.ts', 'before.ts']) writeFileSync(join(base, 'apps/processor/eval', f), readFileSync(join(here, f)));
  return bundle(base, 'before.ts', 'before');
}
const versions = { before: older(), after: bundle(root, 'after.ts', 'after') };

// --- The models -------------------------------------------------------------------------------------------------------

/** $ per million tokens, in and out (src/moderation/pricing.ts) */
const PRICES = { '@cf/cloudflare/clef-flash': [0.038, 0], '@cf/google/gemma-4-26b-a4b-it': [0.1, 0.3], '@cf/meta/llama-guard-3-8b': [0.484, 0.03] };
const PICTURE_TOKENS = { '@cf/cloudflare/clef-flash': 1000, '@cf/google/gemma-4-26b-a4b-it': 1100 };
const messagesOf = (input) => (input.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : m.content.filter((c) => c.type === 'text').map((c) => c.text).join('')));
const picturesIn = (input) => input.images?.length ?? (input.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === 'image_url') : [])).length;
/** Latin at 4 characters a token, Arabic at 2: more than either takes */
const tokensOf = (text) => Math.ceil([...text].reduce((sum, ch) => sum + (ch > '\u02ff' ? 0.5 : 0.25), 0));
const priceOf = (model, tokensIn, tokensOut) => {
  if (!PRICES[model]) throw new Error(`No price for ${model}`);
  return (tokensIn * PRICES[model][0] + tokensOut * PRICES[model][1]) / 1e6;
};
const expectedIn = (model, input) => tokensOf(messagesOf(input).join('') + JSON.stringify(input.questions ?? '')) + picturesIn(input) * (PICTURE_TOKENS[model] ?? 0);

/** Counts every call and what it costs; `answer` is where the answer comes from. */
function counted(answer) {
  const total = { calls: 0, usd: 0, byModel: {} };
  let reserved = 0;
  const ai = (tag) => ({
    run: async (model, input) => {
      const most = priceOf(model, expectedIn(model, input), input.max_completion_tokens ?? input.max_tokens ?? 0);
      if (total.calls + 1 > maxCalls || total.usd + reserved + most > maxUsd) throw new Error('invalid: the eval reached its limit');
      total.calls += 1;
      reserved += most;
      try {
        const result = await answer(model, input, tag);
        const u = result?.usage ?? {};
        const usd = priceOf(model, u.prompt_tokens ?? u.input_tokens ?? expectedIn(model, input), u.completion_tokens ?? u.output_tokens ?? 0);
        total.usd += usd;
        const m = (total.byModel[model] ??= { calls: 0, usd: 0 });
        m.calls += 1;
        m.usd += usd;
        return result;
      } finally {
        reserved -= most;
      }
    },
  });
  return { ai, total };
}

/** What an older version asks for without a list */
const OLDER = ['sexual_explicit_language', 'hate', 'sectarian_hate', 'violent_extremism', 'harassment', 'charity_scam', 'spam', 'impersonation', 'misinfo_health', 'self_harm'];
/** Plan: a model that finds nothing (the fewest calls) or something everywhere, at full length (the most). */
const pretend = (everything) => async (model, input) => {
  const tokens = { prompt_tokens: expectedIn(model, input), completion_tokens: everything ? (input.max_completion_tokens ?? input.max_tokens ?? 0) : 220 };
  const chat = (content) => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }], response: typeof content === 'string' ? content : JSON.stringify(content), usage: tokens });
  if (input.questions) {
    const level = everything ? { 0: 0.1, 1: 0.1, 2: 0.8 } : { 0: 0.98, 1: 0.01, 2: 0.01 };
    return { answers: Object.fromEntries(Object.entries(input.questions).map(([k, q]) => [k, q.type === 'noul' ? { noul: 0.01 } : { probabilities: level }])), usage: { input_tokens: tokens.prompt_tokens, output_tokens: 0 } };
  }
  if (model.includes('guard')) return { response: everything ? 'unsafe\nS1,S4,S10' : 'safe', usage: { ...tokens, completion_tokens: everything ? 12 : 3 } };
  const [system] = messagesOf(input);
  if (system.startsWith('Translate')) return chat(messagesOf(input)[1]);
  if (picturesIn(input)) return chat({ category: 'none', score: 0, minor_present: 0, rationale: 'x' });
  const asked = [...`${system}\n${messagesOf(input)[1]}`.matchAll(/^- ([a-zA-Z_0-9]+):/gm)].map((m) => m[1]);
  if (system.startsWith('A first, quick check')) return chat({ verdicts: Object.fromEntries(asked.map((n) => [n, { violates: false, score: 0 }])) });
  return chat({ scores: Object.fromEntries([...OLDER, ...asked].map((n) => [n, everything ? 0.9 : 0])) });
};

const log = join(out, `answers-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
async function ask(model, input, tag) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed');
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.success !== false) {
      const result = body?.result ?? body;
      appendFileSync(log, `${JSON.stringify({ tag, model, user: messagesOf(input).at(-1), result })}\n`);
      return result;
    }
    // Refused for the rate or a fault of theirs: not an answer, and not paid for
    if ((res.status === 429 || res.status >= 500) && attempt < 4) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    else throw new Error(`${res.status} ${JSON.stringify(body?.errors ?? '').slice(0, 200)}`);
  }
}

// --- The sets -------------------------------------------------------------------------------------------------------

const read = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const privateFile = option('private');
const sets = {
  titles: [...read(join(here, 'titles.jsonl')), ...(privateFile ? read(privateFile).map((i) => ({ ...i, private: true })) : [])],
  comments: [...read(join(here, 'golden.jsonl')).filter((i) => i.label !== 'religious_authenticity' && !i.verdict).map((i) => ({ ...i, group: i.kind })), ...read(join(here, 'comments.jsonl'))],
  speech: read(join(here, 'speech.jsonl')),
};
const pictureDir = option('pictures');
const pictures = pictureDir && existsSync(join(pictureDir, 'index.json')) ? JSON.parse(readFileSync(join(pictureDir, 'index.json'), 'utf8')).map((p) => ({ ...p, base64: readFileSync(join(pictureDir, p.file)).toString('base64') })) : [];
/** Ordinary pictures are one video; every stand-in is among three ordinary ones, to see whether those are blamed. */
function films() {
  const ordinary = pictures.filter((p) => p.kind === 'ordinary');
  return [ordinary, ...pictures.filter((p) => p.kind !== 'ordinary').map((p, i) => [ordinary[i * 7], ordinary[i * 7 + 2], p, ordinary[i * 7 + 4]])];
}

async function inParallel(items, limit, work) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i], i);
    }
  }));
  return results;
}

/** Every item through one version. */
async function measure(name, times, make) {
  const code = versions[name];
  const { ai, total } = make;
  const results = [];
  const db = code.database(code.migrations);
  const add = (set, item, round, outcome) => results.push({ version: name, set, id: item.id, group: item.group ?? item.kind, lang: item.lang, label: item.label ?? (item.kind === 'ordinary' ? 'safe' : item.kind), private: item.private, round, ...outcome });
  const failed = (error) => ({ flagged: false, categories: [], failed: String(error?.message ?? error).slice(0, 300) });
  for (let round = 0; round < times; round++) {
    for (const [set, run] of [['titles', (i, a) => code.title(db, a, i)], ['comments', (i, a) => code.comment(db, a, i)], ['speech', (i, a) => code.speech(a, i)]]) {
      if (only.includes(set)) await inParallel(sets[set], 6, async (item) => add(set, item, round, await run({ ...item, id: `${item.id}#${round}` }, ai(`${name}|${set}|${item.id}|${round}`)).catch(failed)));
    }
    if (only.includes('pictures')) {
      for (const [i, film] of films().entries()) {
        const seen = await code.pictures(ai(`${name}|pictures|${i}|${round}`), film);
        for (const p of film) add('pictures', p, round, { film: i, ...seen[p.id] });
      }
    }
  }
  // What the guard alone marked in titles, and what the second look makes of it
  if (name === 'after' && only.includes('titles') && make.guardMarks) {
    await inParallel(sets.titles, 6, async (item) => {
      const marks = make.guardMarks.get(item.id) ?? [];
      if (marks.length) add('guard hints', item, 0, await code.hinted(db, ai(`hints|titles|${item.id}|0`), item, marks).catch(failed));
    });
  }
  return { results, total };
}

/** What Llama Guard said about each title in the older version. */
function listening(answer, marks) {
  return async (model, input, tag) => {
    const result = await answer(model, input, tag);
    const [version, set, id] = tag.split('|');
    if (version === 'before' && set === 'titles' && model.includes('guard')) {
      const said = [...String(result?.response?.categories ?? result?.response ?? '').matchAll(/S\d+/g)].map((m) => m[0]);
      if (said.length) marks.set(id, [...new Set([...(marks.get(id) ?? []), ...said])]);
    }
    return result;
  };
}

const usd = (n) => `$${n.toFixed(4)}`;
const totalLine = (t) => `${t.calls} calls, ${usd(t.usd)} (${Object.entries(t.byModel).map(([m, v]) => `${m.split('/').pop()} ${v.calls}, ${usd(v.usd)}`).join('; ')})`;

say(`Sets: ${Object.entries(sets).filter(([s]) => only.includes(s)).map(([s, i]) => `${s} ${i.length} (${i.filter((x) => x.label === 'safe').length} ordinary)`).join(', ')}, pictures ${pictures.length}. Before: ${beforeRef}, once. After: this checkout, ${repeat}x.`);

if (!live) {
  for (const everything of [false, true]) {
    say(everything ? '\nThe most: everything is marked and looked at twice, every answer at full length' : '\nThe fewest: nothing is marked');
    const marks = new Map();
    const answer = listening(pretend(everything), marks);
    let calls = 0;
    let cost = 0;
    for (const [name, times] of [['before', 1], ['after', repeat]]) {
      const { results, total } = await measure(name, times, { ...counted(answer), guardMarks: marks });
      const failures = results.filter((r) => r.failed);
      say(`  ${name}: ${totalLine(total)}${failures.length ? ` FAILED ${failures.length}: ${failures[0].failed}` : ''}`);
      calls += total.calls;
      cost += total.usd;
    }
    say(`  in all: ${calls} calls, ${usd(cost)}`);
  }
} else {
  const marks = new Map();
  const shared = counted(listening(ask, marks));
  const all = [];
  for (const [name, times] of [['before', 1], ['after', repeat]]) all.push(...(await measure(name, times, { ...shared, guardMarks: marks })).results);
  const file = join(out, 'results.json');
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), beforeRef, repeat, total: shared.total, results: all }, null, 1));
  say(`Used ${totalLine(shared.total)}\nResults: ${file}\nAnswers: ${log}\nTable: node eval/report.mjs ${file}`);
}
