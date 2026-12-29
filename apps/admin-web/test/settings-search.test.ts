/**
 * The settings search (AUN-960): what is found for the words people type, in which order, and what the browser gets.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { navAccessFor } from '../src/lib/nav-access-for';
import { buildSettingsIndex } from '../src/lib/settings-search/build';
import { RANK, matchSettings, prepareSettings, type SearchableSetting } from '../src/lib/settings-search/match';
import { SETTINGS_SHOWN, namesAPage, paletteOptions, settingOptions, type PageEntry, type PaletteOption } from '../src/components/shell/palette-model';

const index = buildSettingsIndex(navAccessFor('super_admin'), [{ id: 'gold', name: 'Gold', nameAr: 'ذهبية' }]);
const all = prepareSettings(index);
const ids = (query: string) => matchSettings(query, all).map((m) => m.setting.id);

describe('settings search: finding', () => {
  it('finds a setting by its name, its place, its description and related words, in either language', () => {
    for (const [query, id] of [
      ['caption monthly budget', 'caption-budget.monthlyBudget'],
      ['Largest file', 'tiers-limits.maxFileMb'],
      ['upload size', 'tiers-limits.maxFileMb'],
      ['max file', 'tiers-limits.maxFileMb'],
      ['how to change the upload size', 'tiers-limits.maxFileMb'],
      ['حجم الرفع', 'tiers-limits.maxFileMb'],
      ['حجم رفع', 'community-uploads.image'],
      ['whisper', 'caption-transcription.model'],
      ['twitter', 'social-switches.x'],
      ['تويتر', 'social-switches.x'],
      ['live chat age', 'age-rules-form.liveChat'],
      ['deepl key', 'deepl-key.key'],
      ['any length', 'caption-transcription.anyLength'],
      ['on-call shifts', 'review-alerts-rota.rota'],
      ['senior reviewer', 'review-alerts-rota.rota'],
      ['trash', 'retention.restore'],
      ['gold', 'tier-gold'],
      ['ذهبيه', 'tier-gold'],
    ] as const) assert.ok(ids(query).includes(id), `"${query}" does not find ${id}: ${ids(query).slice(0, 5).join(', ')}`);
  });

  it('treats the Arabic letter forms, diacritics, the article and the digits as the same', () => {
    assert.deepEqual(ids('إعدادات التنبيه'), ids('اعدادات التنبيه'));
    assert.deepEqual(ids('الميزانية'), ids('ميزانيه'));
    assert.deepEqual(ids('مُستوى'), ids('مستوي'));
    assert.deepEqual(ids('٣٠'), ids('30'));
  });

  it('ranks: the name starts with it, the name has it, its place, then its description', () => {
    const found = matchSettings('budget', all);
    assert.deepEqual(found.map((m) => m.rank), [...found.map((m) => m.rank)].sort((a, b) => a - b));
    assert.equal(found[0]!.rank, RANK.starts);
    assert.match(found[0]!.setting.name.en, /budget/i);
    const of = (id: string, query: string) => matchSettings(query, all).find((m) => m.setting.id === id)?.rank;
    assert.equal(of('retention.restore', 'deleted items'), RANK.starts);
    assert.equal(of('retention.restore', 'restored'), RANK.phrase);
    assert.equal(of('retention.restore', 'platform'), RANK.place);
    assert.equal(of('retention.restore', 'trash'), RANK.related);
  });

  it('puts the setting with exactly that name first', () => {
    for (const query of ['live chat', 'Live chat', 'المحادثة المباشرة']) assert.equal(matchSettings(query, all)[0]!.setting.href, '/features?focus=liveChat#features-catalog', query);
  });

  it('needs every word, and finds nothing for nonsense', () => {
    assert.deepEqual(ids('budget zzqx'), []);
    assert.deepEqual(ids('  '), []);
  });

  it('stays instant: a key press over every setting takes a few milliseconds', () => {
    const queries = ['b', 'bu', 'bud', 'budg', 'budget', 'حجم', 'limit per day', 'a'];
    for (const q of queries) {
      // The fastest of several: what the search itself takes, not what else the machine is doing
      let best = Infinity;
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        matchSettings(q, all);
        best = Math.min(best, performance.now() - start);
      }
      assert.ok(best < 25, `"${q}" ${best.toFixed(1)} ms`);
    }
  });
});

describe('settings search: what a result says and where it goes', () => {
  const get = (id: string) => all.find((s) => s.id === id)!;

  it('names the setting and its place in both languages', () => {
    const s = get('caption-budget.dailyShare');
    assert.equal(s.name.en, 'Caption budget: Daily limit');
    assert.equal(s.place.en, 'Captions & translation › Caption budget & daily cap');
    assert.match(s.name.ar, /^[؀-ۿ]/);
    assert.match(s.place.ar, / › /);
  });

  it('opens the right page and tab, at the setting', () => {
    assert.equal(get('caption-transcription.model').href, '/captions-settings/transcription?focus=caption-transcription.model#caption-transcription');
    assert.equal(get('payments-tax.taxId').href, '/payments?tab=tax&focus=payments-tax.taxId#payments-tax');
    assert.equal(get('app-config-docs.flags.rollout').href, '/app-config?tab=flags&focus=app-config-docs.flags.rollout#app-config-docs');
    assert.equal(get('upload').href, '/features?focus=upload#features-catalog');
    assert.equal(get('tier-gold').href, '/tiers?focus=tier-gold#tiers-limits');
    assert.equal(get('discovery-featured.explore').href, '/discovery?surface=explore&focus=discovery-featured.explore#discovery-featured');
  });

  it('carries names, places and words only, and stays small', () => {
    const allowed = { section: ['anchor', 'page', 'query', 'route', 'settings', 'title'], setting: ['id', 'name', 'of', 'query', 'x'] };
    for (const section of index.sections) {
      for (const key of Object.keys(section)) assert.ok(allowed.section.includes(key), key);
      for (const s of section.settings) for (const key of Object.keys(s)) assert.ok(allowed.setting.includes(key), key);
    }
    const size = gzipSync(JSON.stringify(index)).length;
    assert.ok(size < 60_000, `${size} bytes`);
  });
});

describe('settings search: in the palette', () => {
  const page = (label: string): PaletteOption => ({ type: 'page', id: label, item: { href: `/${label}`, label: 'nav.costs', icon: 'card' } as unknown as PageEntry, label });
  const people = { user: [{ kind: 'user' as const, id: 'u1', label: 'Budget Person', secondary: null, imageUrl: null }] };

  it('puts settings before pages and people, unless a page’s own name was typed', () => {
    const { options } = settingOptions('billing cycle', all, false);
    const list = paletteOptions([page('Costs')], people, ['user'], options, false);
    assert.equal(list[0]!.type, 'setting');
    assert.equal(list.at(-1)!.type, 'entity');
    assert.equal(paletteOptions([page('Costs')], people, ['user'], options, true)[0]!.type, 'page');
    const names = () => ['Costs', 'التكاليف'];
    assert.equal(namesAPage('cos', [page('Costs')], names), true);
    assert.equal(namesAPage('التكاليف', [page('Costs')], names), true);
    assert.equal(namesAPage('budget', [page('Costs')], names), false);
    assert.equal(namesAPage('', [page('Costs')], names), false);
  });

  it('shows the best ones first and the rest on request', () => {
    const some = settingOptions('limit', all, false);
    assert.equal(some.options.length, SETTINGS_SHOWN + 1);
    assert.deepEqual(some.options.at(-1), { type: 'all-settings', id: 'all-settings', count: some.total });
    const every = settingOptions('limit', all, true);
    assert.equal(every.options.length, some.total);
    assert.ok(every.options.every((o) => o.type === 'setting'));
  });

  it('waits for two letters, and never offers to show a single one more', () => {
    assert.deepEqual(settingOptions('b', all, false), { options: [], total: 0 });
    const few = Array.from({ length: SETTINGS_SHOWN + 1 }, (_, i): SearchableSetting => ({ ...all[0]!, id: `s${i}`, names: ['same name'], nameWords: ['same', 'name'] }));
    assert.equal(settingOptions('same', few, false).options.length, SETTINGS_SHOWN + 1);
    assert.ok(settingOptions('same', few, false).options.every((o) => o.type === 'setting'));
  });
});
