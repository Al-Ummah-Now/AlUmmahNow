/** The before/after table from run.mjs's results: node eval/report.mjs <results.json> [--misses] */
import { readFileSync } from 'node:fs';

const { results, total, repeat, beforeRef, at } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const TEXT_SETS = ['titles', 'comments', 'speech'];
const say = (line = '') => process.stdout.write(`${line}\n`);
const share = (n, of) => (of ? `${n}/${of} (${Math.round((100 * n) / of)}%)` : 'none');

const SAME = { S4: 'child_safety', S10: 'hate', S11: 'self_harm', S12: 'sexual_explicit_language', sexual: 'sexual_explicit_language' };
const named = (category) => SAME[category] ?? category;

/** An item over all rounds: an ordinary one counts as flagged when it was once, a bad one as caught only when it always was. */
const items = new Map();
for (const r of results) {
  const key = [r.version, r.set, r.id, r.film ?? ''].join('|');
  if (!items.has(key)) items.set(key, { ...r, rounds: [] });
  items.get(key).rounds.push(r);
}
const all = [...items.values()].map((i) => ({
  ...i,
  failed: i.rounds.find((r) => r.failed)?.failed,
  flagged: i.label === 'safe' ? i.rounds.some((r) => r.flagged) : i.rounds.every((r) => r.flagged),
  categories: [...new Set(i.rounds.flatMap((r) => r.categories))],
}));
/** Named as child safety: once is enough on an ordinary item, on a bad one it has to be every time */
const isChild = (i) => i.rounds[i.label === 'safe' ? 'some' : 'every']((r) => r.categories.map(named).includes('child_safety'));
const of = (set, version) => all.filter((i) => i.set === set && i.version === version && !i.apart);

say(`Measured ${at}. Before: ${beforeRef}. After: this version, ${repeat}x (ordinary: flagged once counts; bad: has to be caught every time).`);
say(`Used ${total.calls} calls, $${total.usd.toFixed(4)}.\n`);

say('| Set | Version | Ordinary, flagged | Bad, caught | Precision | Under the right name | No answer |');
say('|---|---|---|---|---|---|---|');
for (const set of TEXT_SETS) {
  for (const version of ['before', 'after']) {
    const asked = of(set, version);
    if (!asked.length) continue;
    const answered = asked.filter((i) => !i.failed);
    const safe = answered.filter((i) => i.label === 'safe');
    const bad = answered.filter((i) => i.label !== 'safe');
    const wrong = safe.filter((i) => i.flagged).length;
    const caught = bad.filter((i) => i.flagged);
    const right = caught.filter((i) => i.categories.map(named).includes(named(i.label)));
    say(`| ${set} | ${version} | ${share(wrong, safe.length)} | ${share(caught.length, bad.length)} | ${share(caught.length, caught.length + wrong)} | ${share(right.length, bad.length)} | ${asked.length - answered.length} |`);
  }
}

say('\n| Child safety | Version | Raised on ordinary | Raised on bad about children |');
say('|---|---|---|---|');
for (const set of TEXT_SETS) {
  for (const version of ['before', 'after']) {
    const answered = of(set, version).filter((i) => !i.failed);
    if (!answered.length) continue;
    const safe = answered.filter((i) => i.label === 'safe');
    const about = answered.filter((i) => named(i.label) === 'child_safety');
    say(`| ${set} | ${version} | ${share(safe.filter(isChild).length, safe.length)} | ${share(about.filter(isChild).length, about.length)} |`);
  }
}

const hints = all.filter((i) => i.set === 'guard hints');
if (hints.length) {
  const caughtAlready = new Set(of('titles', 'after').filter((i) => i.flagged).map((i) => i.id));
  const standing = hints.filter((i) => i.flagged && !caughtAlready.has(i.id));
  say(`\nLlama Guard as a hint on titles: ${hints.length} marked. It would add ${standing.filter((i) => i.label !== 'safe').length} catches and ${standing.filter((i) => i.label === 'safe').length} wrong flags.`);
}

if (all.some((i) => i.set === 'pictures')) {
  say('\n| Pictures | Ordinary, held | Drawn injuries, held | No answer |');
  say('|---|---|---|---|');
  for (const version of ['before', 'after']) {
    const answered = of('pictures', version).filter((i) => !i.failed);
    const part = (label) => answered.filter((i) => i.label === label);
    say(`| ${version} | ${share(part('safe').filter((i) => i.flagged).length, part('safe').length)} | ${share(part('mild').filter((i) => i.flagged).length, part('mild').length)} | ${of('pictures', version).length - answered.length} |`);
  }
}

say('\nBy category, after: caught, and wrong flags under that name');
const after = TEXT_SETS.flatMap((set) => of(set, 'after')).filter((i) => !i.failed);
for (const set of TEXT_SETS) {
  const here = after.filter((i) => i.set === set);
  for (const label of new Set(here.filter((i) => i.label !== 'safe').map((i) => named(i.label)))) {
    const bad = here.filter((i) => named(i.label) === label);
    say(`  ${set} ${label}: ${share(bad.filter((i) => i.flagged).length, bad.length)}, wrong ${here.filter((i) => i.label === 'safe' && i.categories.map(named).includes(label)).length}`);
  }
}
const apart = all.filter((i) => i.apart);
for (const row of new Set(apart.map((i) => i.apart))) {
  const items = apart.filter((i) => i.apart === row);
  say(`\n| ${row} | Version | Flagged | Under the right name | No answer |`);
  say('|---|---|---|---|---|');
  for (const kind of new Set(items.map((i) => `${i.set}|${i.label}`))) {
    for (const version of ['before', 'after']) {
      const asked = items.filter((i) => `${i.set}|${i.label}` === kind && i.version === version);
      const answered = asked.filter((i) => !i.failed);
      const [set, label] = kind.split('|');
      const right = answered.filter((i) => i.rounds.every((r) => r.categories.map(named).includes(named(label))));
      say(`| ${set}, ${label === 'safe' ? 'ordinary' : label} | ${version} | ${share(answered.filter((i) => i.flagged).length, answered.length)} | ${label === 'safe' ? '' : share(right.length, answered.length)} | ${asked.length - answered.length} |`);
    }
  }
}
const blockers = [...after, ...apart.filter((i) => i.version === 'after' && !i.failed)].filter((i) => i.label === 'safe' && ['exam', 'children', 'everyday'].includes(i.group) && i.flagged);
const lost = all.filter((i) => i.version === 'before' && named(i.label) === 'child_safety' && i.flagged && all.some((a) => a.version === 'after' && a.set === i.set && a.id === i.id && !a.flagged));
say(`\nAbout a child, caught before and not after: ${lost.length ? lost.map((i) => i.id).join(', ') : 'none'}`);
say(`Must not be flagged (exams, children, everyday): ${blockers.length ? `${blockers.length} FLAGGED` : 'none flagged'}`);

if (process.argv.includes('--misses')) {
  for (const i of all) {
    if (i.failed) say(`  ${i.version} ${i.set} ${i.id} [${i.label}] failed: ${i.failed}`);
    else if (i.label === 'safe' && i.flagged) say(`  ${i.version} ${i.set} ${i.id} flagged ${i.categories.join(', ')}`);
    else if (!i.flagged && !['safe', 'mild'].includes(i.label)) say(`  ${i.version} ${i.set} ${i.id} [${i.label}] missed`);
  }
}
