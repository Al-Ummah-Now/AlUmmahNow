/**
 * The admin regrouped by subject (owner, 2026-12-01: "why processing is not made into 2 tab or even better why its
 * video list not with delivery … i think you have serious issues with pages and analytics"): one Media pipeline
 * area, one Analytics area, and Bot protection, Jobs, Indices and database capacity as tabs of Operations.
 * Old links move in one hop with their query kept (src/lib/legacy-routes.ts, run by middleware.ts); every tab page
 * checks its own tab (src/lib/area-access.ts) by the same rule as the sidebar, the tab bar and ⌘K.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_ROUTES, legacyRoute } from '../src/lib/legacy-routes';
import { SUB_PAGES, visibleItems, visibleSubPages } from '../src/components/shell/nav-model';
import { navAccessFor } from '../src/lib/nav-access-for';
import { parseView, viewQuery } from '../src/app/(protected)/media/processing/labels';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const app = (path: string) => src(`app/(protected)${path}`);
const move = (path: string, query = '') => legacyRoute(path, new URLSearchParams(query));

describe('old links', () => {
  it('every old page moves to its tab', () => {
    const expected: Record<string, string> = {
      '/processing': '/media/processing',
      '/delivery': '/media/delivery',
      '/delivery/live': '/media',
      '/delivery/jobs': '/media/processing?job=all',
      '/delivery/troubleshooting': '/media/troubleshooting',
      '/delivery/hdr': '/media/hdr',
      '/media-providers': '/media/providers',
      '/backfill': '/media/backfill',
      '/stale-uploads': '/media/stale-uploads',
      '/video-formats': '/media/formats',
      '/site-visits': '/analytics',
      '/web-vitals': '/analytics/web-vitals',
      '/abuse': '/operations/abuse',
      '/jobs': '/operations/jobs',
      '/indices': '/operations/indices',
      '/costs/databases': '/operations/d1',
      '/costs/settings': '/costs/alerts',
    };
    for (const [from, to] of Object.entries(expected)) assert.equal(move(from), to, from);
    assert.deepEqual(LEGACY_ROUTES.map((r) => r.from).sort(), Object.keys(expected).sort(), 'every rule is tested');
  });

  it('keeps every query parameter, in order', () => {
    assert.equal(move('/processing', 'status=failed&offset=50'), '/media/processing?status=failed&offset=50');
    assert.equal(move('/site-visits', 'days=90'), '/analytics?days=90');
    assert.equal(move('/backfill', 'run=r1'), '/media/backfill?run=r1');
    assert.equal(move('/delivery/troubleshooting', 'video=abc12345'), '/media/troubleshooting?video=abc12345');
    assert.equal(move('/web-vitals', 'env=qa&page=%2Fwatch'), '/analytics/web-vitals?env=qa&page=%2Fwatch');
    assert.equal(move('/delivery', 'days=7'), '/media/delivery?days=7');
  });

  it('the one-page Delivery links pick the tab that holds them', () => {
    // ?video= was the troubleshooting panel; e-mails and needs-action items carry it
    assert.equal(move('/delivery', 'video=abc12345'), '/media/troubleshooting?video=abc12345');
    // ?status= was the Transcodes list: now the R2 transcode filter of Processing
    assert.equal(move('/delivery', 'status=failed'), '/media/processing?job=failed');
    assert.equal(move('/delivery/jobs', 'status=queued&x=1'), '/media/processing?x=1&job=queued');
    assert.equal(move('/delivery/jobs'), '/media/processing?job=all');
  });

  it('the old Costs "Alerts and connections" tab: Alerts, or Connections for a link to a section that moved there', () => {
    // Split into Alerts and Connections (owner, 2026-12-09). A hash stays with the browser; the Alerts tab forwards
    // #connections and #rates (costs/HashRedirect.tsx, test/page-tabs.test.ts)
    assert.equal(move('/costs/settings'), '/costs/alerts');
    assert.equal(move('/costs/settings/'), '/costs/alerts');
    assert.equal(move('/costs/settings', 'focus=thresholds'), '/costs/alerts?focus=thresholds');
    assert.equal(move('/costs/settings', 'focus=connections'), '/costs/connections?focus=connections');
    assert.equal(move('/costs/settings', 'focus=connection-cloudflare_old'), '/costs/connections?focus=connection-cloudflare_old');
    assert.equal(move('/costs/settings', 'focus=rates'), '/costs/rates?focus=rates');
    assert.equal(move('/costs/settings', 'focus=ratesx'), '/costs/alerts?focus=ratesx');
    for (const path of ['/costs/alerts', '/costs/connections']) assert.equal(move(path), null, path);
  });

  it('a job page and a trailing slash move too; nothing else does', () => {
    assert.equal(move('/jobs/abc'), '/operations/jobs');
    assert.equal(move('/indices/'), '/operations/indices');
    for (const path of ['/', '/dashboard', '/media', '/media/processing', '/analytics', '/operations/jobs', '/jobsx', '/videos', '/costs', '/live-streaming', '/processingx']) {
      assert.equal(move(path), null, path);
    }
  });

  it('one hop: no target is itself an old path, and every target is a tab', () => {
    const tabs = Object.values(SUB_PAGES).flat().map((p) => p.href);
    for (const rule of LEGACY_ROUTES) {
      const to = (move(rule.from) ?? '').split('?')[0];
      assert.equal(move(to), null, `${rule.from} → ${to} moves again`);
      assert.ok(tabs.includes(to), `${rule.from} → ${to} is a tab`);
    }
    for (const [from, q] of [['/delivery', 'video=a'], ['/delivery', 'status=failed'], ['/delivery/jobs', '']] as const) {
      assert.equal(move((move(from, q) ?? '').split('?')[0]), null);
    }
  });

  it('middleware moves them with a 307 before anything else, and runs on every old path', () => {
    const mw = src('middleware.ts');
    assert.match(mw, /legacyRoute\(request\.nextUrl\.pathname, request\.nextUrl\.searchParams\)/);
    assert.match(mw, /NextResponse\.redirect\(new URL\(moved, request\.nextUrl\), 307\)/);
    assert.ok(mw.indexOf('legacyRoute(') < mw.indexOf('refreshSessionMiddleware(request'), 'before the session refresh');
  });

  it('the Processing view reads the old ?status= and ?job= and writes one query back', () => {
    assert.deepEqual(parseView({ status: 'failed' }), { kind: 'upload', filter: 'failed' });
    assert.deepEqual(parseView({ job: 'failed' }), { kind: 'job', status: 'failed' });
    assert.deepEqual(parseView({ show: 'job:queued' }), { kind: 'job', status: 'queued' });
    assert.deepEqual(parseView({ show: 'stalled' }), { kind: 'upload', filter: 'stalled' });
    assert.deepEqual(viewQuery({ kind: 'job', status: 'all' }), { job: 'all' });
  });
});

describe('permissions', () => {
  const roles = ['moderator', 'admin', 'super_admin'] as const;

  it('each role sees an area when it may open any of its tabs, and its link opens the first one', () => {
    const want: Record<(typeof roles)[number], Record<string, string | null>> = {
      moderator: { '/media': '/media', '/analytics': '/analytics', '/operations': '/operations/jobs' },
      admin: { '/media': '/media', '/analytics': '/analytics', '/operations': '/operations' },
      super_admin: { '/media': '/media', '/analytics': '/analytics', '/operations': '/operations' },
    };
    for (const role of roles) {
      const access = navAccessFor(role);
      for (const [area, to] of Object.entries(want[role])) {
        const item = visibleItems(access).find((i) => i.href === area);
        assert.equal(item ? item.to ?? item.href : null, to, `${role} ${area}`);
        assert.equal(visibleSubPages(area, access)[0]?.href ?? null, to, `${role} ${area}: first tab`);
      }
    }
    assert.equal(visibleItems(navAccessFor('user')).find((i) => i.href === '/media'), undefined);
  });

  it('a moderator reads the live transcodes, Site visits, Jobs, Captions jobs, Shorts jobs and Indices, nothing else of these areas', () => {
    const m = navAccessFor('moderator');
    assert.deepEqual(visibleSubPages('/media', m).map((p) => p.id), ['overview']);
    assert.deepEqual(visibleSubPages('/analytics', m).map((p) => p.id), ['visits']);
    assert.deepEqual(visibleSubPages('/operations', m).map((p) => p.id), ['jobs', 'caption-jobs', 'shorts-jobs', 'indices']);
  });

  it('every tab page checks its own tab, with the id the registry gives it', () => {
    for (const [area, pages] of Object.entries(SUB_PAGES)) {
      if (area === '/costs' || area === '/newsletter') continue;
      for (const p of pages) {
        const file = existsSync(new URL(`../src/app/(protected)${p.href}/page.tsx`, import.meta.url)) ? `${p.href}/page.tsx` : `${area}/[kind]/page.tsx`;
        const text = app(file);
        const fixed = new RegExp(`requireTab\\('${area}', '${p.id}'\\)`);
        // Areas whose tabs share their loading: the page names its tab, the shared part checks that one
        const shared = /<(\w+TabPage) tab="([\w-]+)"/.exec(text);
        if (shared) {
          assert.equal(shared[2], p.id, `${p.href} renders its own tab`);
          assert.ok(app(`${area}/${shared[1]}.tsx`).includes(`requireTab('${area}', tab)`), `${area}/${shared[1]} checks the tab it is given`);
          continue;
        }
        assert.ok(fixed.test(text) || (file.includes('[kind]') && /requireTab\('\/operations', kind\)/.test(text)), `${p.href} (${file}) checks requireTab('${area}', '${p.id}')`);
      }
    }
  });

  it('an area with no open tab says so instead of showing an empty tab bar', () => {
    const layout = src('components/AreaLayout.tsx');
    assert.match(layout, /if \(!tabs\.length\) return <ErrorAlert testId=\{noAccessTestId\}>/);
    for (const area of ['media', 'analytics', 'operations']) assert.match(app(`/${area}/layout.tsx`), /noAccess="[a-zA-Z]+\.noAccess"/);
  });
});

describe('error isolation', () => {
  it('each area has an error boundary that keeps its title and tabs', () => {
    for (const area of ['/media', '/analytics', '/operations']) {
      assert.ok(existsSync(new URL(`../src/app/(protected)${area}/error.tsx`, import.meta.url)), area);
    }
  });

  it('Processing: a failed transcode read only empties that column, the list stays', () => {
    const page = app('/media/processing/page.tsx');
    assert.match(page, /async function jobsOf\(ids: string\[\]\): Promise<Record<string, MediaJob> \| null>/);
    assert.match(page, /return null;\n {2}\}/);
    assert.match(page, /jobs === null && items\.length > 0 && \(/);
    assert.match(page, /data-testid="processing-jobs-error"/);
  });

  it('the Overview: the live transcodes and the background check fail apart', () => {
    const page = app('/media/page.tsx');
    assert.match(page, /Promise\.allSettled\(\[\s*getMediaLive\(\),/);
    assert.match(page, /testId="media-attention-error"/);
  });
});

describe('labels', () => {
  it('every new string is in English and Arabic; Arabic says «مرئي», never «فيديو»', () => {
    for (const ns of ['mediaArea', 'analyticsArea'] as const) {
      assert.deepEqual(Object.keys(ar[ns]).sort(), Object.keys(en[ns]).sort(), ns);
      assert.doesNotMatch(JSON.stringify(ar[ns]), /فيديو/);
    }
    for (const key of ['media', 'analytics', 'groupMedia'] as const) assert.ok(en.nav[key] && ar.nav[key], key);
    assert.deepEqual(Object.keys(ar.subPages.media).sort(), Object.keys(en.subPages.media).sort());
    assert.deepEqual(Object.keys(ar.subPages.analytics).sort(), Object.keys(en.subPages.analytics).sort());
  });

  it('the pipeline\'s list is Processing «المعالجة», not a second "Videos"', () => {
    assert.equal(createTranslator('en')('subPages.media.processing'), 'Processing');
    assert.equal(createTranslator('ar')('subPages.media.processing'), 'المعالجة');
  });
});

describe('no link to an old path is left', () => {
  const OLD = /(?:href=|itemUrl:|href:|push\(|replace\(|redirect\()\s*[{`'"(]*\s*[`'"]\/(?:processing|delivery|media-providers|backfill|stale-uploads|video-formats|site-visits|web-vitals|abuse|jobs|indices|costs\/databases|costs\/settings)(?:[`'"?#/]|\$\{)/;
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(name) ? [full] : [];
    });

  it('in admin-web', () => {
    const root = fileURLToPath(new URL('../src', import.meta.url));
    const hits = walk(root).filter((f) => !f.endsWith('legacy-routes.ts')).filter((f) => OLD.test(readFileSync(f, 'utf8')));
    assert.deepEqual(hits, []);
  });
});
