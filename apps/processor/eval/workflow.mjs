/** What the "Review eval" workflow runs (.github/workflows/review-eval.yml): one call, the sets, or the timing. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asking, assertAllowed, counted, here, say, totalLine } from './client.mjs';

const { WHAT: what, OUT: out, MAX_CALLS, MAX_USD } = process.env;
if (!out) throw new Error('OUT is not set');
const share = join(out, 'share');
mkdirSync(share, { recursive: true });
const run = (script, ...args) => execFileSync(process.execPath, ['--no-warnings', join(here, script), ...args], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 }).toString();

if (what === 'probe') {
  assertAllowed();
  const { ai, total } = counted(asking(), { calls: 1, usd: 0.001 });
  const result = await ai('probe').run('@cf/google/gemma-4-26b-a4b-it', { messages: [{ role: 'user', content: 'Answer with the word ok.' }], max_completion_tokens: 5, temperature: 0, chat_template_kwargs: { enable_thinking: false } });
  say(`Workers AI answered: ${JSON.stringify(result?.choices?.[0]?.message?.content ?? result?.response ?? null)}`);
  say(`Used ${totalLine(total)}`);
} else if (what === 'sets') {
  say(run('pictures.mjs', join(out, 'pictures')));
  say(run('run.mjs', '--live', '--max-calls', MAX_CALLS, '--max-usd', MAX_USD, '--repeat', '3', '--out', out, '--pictures', join(out, 'pictures')));
  const report = run('report.mjs', join(out, 'results.json'), '--misses');
  say(report);
  writeFileSync(join(share, 'report.md'), report);
  // Private items: their number and result stay in the log, and nothing of them in the artifact
  const { results, ...rest } = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
  writeFileSync(join(share, 'results.json'), JSON.stringify({ ...rest, results: results.filter((r) => !r.private) }, null, 1));
  copyFileSync(join(out, 'answers.jsonl'), join(share, 'answers.jsonl'));
  for (const file of ['report.md', 'results.json', 'answers.jsonl']) {
    const text = readFileSync(join(share, file), 'utf8');
    if ((process.env.REVIEW_EVAL_PRIVATE_TITLES ?? '').split('\n').some((t) => t.trim() && (text.includes(t.trim()) || text.includes(t.trim().normalize('NFKC'))))) {
      writeFileSync(join(share, file), '');
      throw new Error(`${file} held a private title and was emptied`);
    }
  }
} else if (what === 'timing') {
  say(run('timing.mjs', '--live', '--max-calls', '7', '--max-usd', '0.04', '--out', out));
} else throw new Error('WHAT is probe, sets or timing');
