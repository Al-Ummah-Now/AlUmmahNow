/**
 * Integrity, access-control, redirect-survival, and rendering tests for the admin
 * settings relations registry (src/lib/settings-relations.ts) and shared components
 * (src/components/settings/).
 *
 * Owner rule (2026-12-06): "if a setting is related to other settings, it should have links to it".
 * Fails if any relation points to a missing route or missing anchor on disk, if any edge lacks
 * its reverse link, or if an inaccessible setting renders as a clickable link.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FEATURE_KEYS } from '@al-ummah/shared-types';
import {
  SETTING_IDS,
  SETTINGS_REGISTRY,
  SETTINGS_RELATIONS,
  canAccessSetting,
  featureSettingId,
  getRelatedSettings,
  getRelatedSettingsFor,
  invertRelationKind,
  type SettingId,
} from '../src/lib/settings-relations';
import { FOCUS_PARAM, readFocusAnchor, settingAnchorId, settingHref } from '../src/components/settings/anchor';
import { RelatedSettings } from '../src/components/settings/RelatedSettings';
import { navAccessFor } from '../src/lib/nav-access-for';
import { encodeState, loginPath, returnPathFromState, safeReturnPath } from '../src/lib/login-flow';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

// tsx compiles JSX in classic mode
(globalThis as unknown as { React: unknown }).React = React;

const SRC_ROOT = join(__dirname, '../src');
const PROTECTED_ROOT = join(SRC_ROOT, 'app/(protected)');

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsxFiles(full));
    else if (entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const ALL_TSX_SOURCES = collectTsxFiles(SRC_ROOT).map((file) => ({
  file,
  content: readFileSync(file, 'utf8'),
}));

function hasInSource(pattern: RegExp): boolean {
  return ALL_TSX_SOURCES.some(({ content }) => pattern.test(content));
}

describe('settings-relations registry integrity', () => {
  it('registers every SettingId with a matching id and at least one relation', () => {
    assert.deepEqual(Object.keys(SETTINGS_REGISTRY).sort(), [...SETTING_IDS].sort());
    for (const id of SETTING_IDS) {
      const def = SETTINGS_REGISTRY[id];
      assert.equal(def.id, id);
      assert.ok(def.route.startsWith('/'), `${id}: route must start with /`);
      assert.ok(getRelatedSettings(id).length > 0, `${id}: setting has no relations`);
    }
  });

  it('has no self-loops, unknown targets, or duplicate edges', () => {
    const seenPairs = new Set<string>();
    for (const edge of SETTINGS_RELATIONS) {
      assert.ok(edge.from in SETTINGS_REGISTRY, `Unknown from id: ${edge.from}`);
      assert.ok(edge.to in SETTINGS_REGISTRY, `Unknown to id: ${edge.to}`);
      assert.notEqual(edge.from, edge.to, `Self-loop on ${edge.from}`);
      const pair = [edge.from, edge.to].sort().join('::');
      assert.ok(!seenPairs.has(pair), `Duplicate relation between ${edge.from} and ${edge.to}`);
      seenPairs.add(pair);
    }
  });

  it('resolves every relation bidirectionally with exact inverse kinds', () => {
    for (const id of SETTING_IDS) {
      for (const rel of getRelatedSettings(id)) {
        const back = getRelatedSettings(rel.target.id).find((r) => r.target.id === id);
        assert.ok(back, `Missing reverse link from ${rel.target.id} back to ${id}`);
        assert.equal(back.kind, invertRelationKind(rel.kind), `Mismatched reverse kind for ${id} ↔ ${rel.target.id}`);
      }
    }
  });

  it('every route exists as a real Next.js page under src/app/(protected)', () => {
    const uniqueRoutes = new Set(Object.values(SETTINGS_REGISTRY).map((d) => d.route));
    for (const route of uniqueRoutes) {
      const pagePath = join(PROTECTED_ROOT, route.replace(/^\//, ''), 'page.tsx');
      assert.ok(existsSync(pagePath), `Missing route page for ${route}: expected ${pagePath}`);
    }
  });

  it('every owned setting anchor and <RelatedSettings> mount exists in source code', () => {
    const featureKeys = new Set<string>(FEATURE_KEYS);
    for (const def of Object.values(SETTINGS_REGISTRY)) {
      if (def.externalOwner) continue;

      assert.ok(def.anchor.length > 0, `${def.id}: owned setting must declare a non-empty anchor`);

      // Anchor exists in rendered JSX (via settingAnchorId(id), id="<anchor>", R2_SETTINGS_ID, or feature key row)
      const isFeatureRow = def.route === '/features' && featureKeys.has(def.anchor);
      if (isFeatureRow) {
        assert.ok(hasInSource(/id=\{item\.key\}/), 'FeaturesView must render id={item.key}');
        assert.equal(featureSettingId(def.anchor), def.id);
      } else if (def.id === 'media-r2-transcode') {
        assert.equal(def.anchor, 'r2-settings');
        assert.ok(hasInSource(/id=\{R2_SETTINGS_ID\}/), 'R2Settings must render id={R2_SETTINGS_ID}');
      } else {
        const anchorRe = new RegExp(`(settingAnchorId\\(['"]${def.id}['"]\\)|id=['"]${def.anchor}['"])`);
        assert.ok(anchorRe.test(ALL_TSX_SOURCES.map((s) => s.content).join('\n')), `Missing anchor "${def.anchor}" for setting "${def.id}"`);
      }

      // Component mount exists (direct <RelatedSettings settingId="..."> or featureSettingId lookup)
      if (!isFeatureRow) {
        const mountRe = new RegExp(`<RelatedSettings[^>]*settingId=['"]${def.id}['"]`);
        assert.ok(hasInSource(mountRe), `Missing <RelatedSettings settingId="${def.id}" /> mount in source`);
      }
    }
  });

  it('matches the cross-agent contract for /captions-settings anchors and /costs filters', () => {
    // One route per tab since 2026-12-20 (test/caption-settings-tabs.test.ts checks each anchor is on its tab)
    const captionAnchors = { 'caption-budget': '/captions-settings', 'caption-transcription': '/captions-settings/transcription', 'caption-translation': '/captions-settings/translation', 'caption-deepl': '/captions-settings/translation', 'caption-inline': '/captions-settings/titles' } as const;
    for (const [id, route] of Object.entries(captionAnchors) as [keyof typeof captionAnchors, string][]) {
      const def = SETTINGS_REGISTRY[id];
      assert.equal(def.route, route);
      assert.equal(def.anchor, id);
      assert.equal(def.externalOwner, 'caption-settings');
    }

    assert.equal(settingHref('costs-workers-ai'), '/costs?vendor=cloudflare&product=workers_ai');
    assert.equal(settingHref('costs-containers'), '/costs?vendor=cloudflare&product=containers');
    assert.equal(settingHref('costs-r2'), '/costs?vendor=cloudflare&product=r2');
    assert.equal(settingHref('costs-bunny'), '/costs?vendor=bunny');
    assert.equal(settingHref('costs-deepl'), '/costs?vendor=deepl');
    assert.equal(settingHref('costs-resend'), '/costs?vendor=resend');
    assert.equal(settingHref('costs-connections'), '/costs/connections?focus=connections#connections');
    assert.equal(settingHref('costs-thresholds'), '/costs/alerts?focus=thresholds#thresholds');
    assert.equal(settingHref('costs-fixed'), '/costs/fixed?focus=fixed-costs#fixed-costs');
  });
});

describe('anchor helper and sign-in redirect survival', () => {
  it('survives the full login redirect pipeline even when #hash is stripped', () => {
    const cases: Array<{ id: SettingId; expectedAnchor: string; expectedParams: Record<string, string> }> = [
      { id: 'platform-download-rate-limit', expectedAnchor: 'download-rate-limit', expectedParams: {} },
      { id: 'payments-providers', expectedAnchor: 'payments-providers', expectedParams: { tab: 'providers' } },
      { id: 'caption-deepl', expectedAnchor: 'caption-deepl', expectedParams: {} },
      { id: 'media-r2-transcode', expectedAnchor: 'r2-settings', expectedParams: {} },
    ];

    for (const c of cases) {
      const href = settingHref(c.id);
      assert.ok(href.includes(`${FOCUS_PARAM}=${c.expectedAnchor}`), `${c.id}: href carries ?focus=`);
      assert.ok(href.endsWith(`#${c.expectedAnchor}`), `${c.id}: href carries #anchor`);

      // Simulate browser stripping #hash before hitting middleware → /login → OAuth state → callback
      const serverSeenPath = href.split('#')[0];
      const safe = safeReturnPath(serverSeenPath);
      assert.equal(safe, serverSeenPath, `${c.id}: safeReturnPath keeps query`);
      const loginUrl = loginPath(safe);
      const returnParam = new URL(loginUrl, 'https://admin.invalid').searchParams.get('return');
      const oauthState = encodeState('1234567890abcdef1234567890abcdef', returnParam!);
      const afterSignIn = returnPathFromState(oauthState);

      const landed = new URL(afterSignIn, 'https://admin.invalid');
      assert.equal(landed.hash, '', 'OAuth redirect has no fragment');
      assert.equal(readFocusAnchor(landed.search, landed.hash), c.expectedAnchor, `${c.id}: anchor survived sign-in redirect`);
      for (const [k, v] of Object.entries(c.expectedParams)) {
        assert.equal(landed.searchParams.get(k), v, `${c.id}: filter param ${k} survived sign-in redirect`);
      }
    }
  });

  it('falls back to #hash and rejects unsafe anchor values', () => {
    assert.equal(readFocusAnchor('', '#r2-settings'), 'r2-settings');
    assert.equal(readFocusAnchor('?focus=download-rate-limit', '#other'), 'download-rate-limit');
    assert.equal(readFocusAnchor('?focus=<script>', ''), null);
    assert.equal(readFocusAnchor('', '#%ZZ'), null);
    assert.equal(settingAnchorId('platform-credentials'), 'platform-credentials');
  });
});

describe('access control and RelatedSettings rendering', () => {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string | null; children?: React.ReactNode }>;
  const Component = RelatedSettings as unknown as React.FC<{ settingId: SettingId; access: ReturnType<typeof navAccessFor> | null }>;

  const render = (settingId: SettingId, role: string | undefined, locale: 'en' | 'ar' = 'en') =>
    renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, theme: null },
        React.createElement(Component, { settingId, access: role ? navAccessFor(role) : null }),
      ),
    );

  it('renders accessible targets as links for super_admin and locks super-admin targets for admin', () => {
    const superHtml = render('media-providers', 'super_admin');
    assert.match(superHtml, /data-testid="related-setting-link"[^>]*data-target="platform-credentials"/);
    assert.match(superHtml, /href="\/costs\?vendor=cloudflare&amp;product=r2"/);
    assert.match(superHtml, /href="\/costs\?vendor=bunny"/);
    assert.doesNotMatch(superHtml, /data-testid="related-setting-locked"/);

    // Regular admin cannot open super_admin platform-credentials: shown as plain text, not a dead link
    const adminHtml = render('media-providers', 'admin');
    assert.match(adminHtml, /data-testid="related-setting-locked"[^>]*data-target="platform-credentials"/);
    assert.doesNotMatch(adminHtml, /href="\/platform-settings[^"]*platform-credentials/);
  });

  it('shows restricted targets as plain text for moderators and review-only accounts', () => {
    const modHtml = render('ai-moderation-caps', 'moderator');
    // Moderator has ops=false, so Costs Workers AI must render as plain text, never a dead link
    assert.match(modHtml, /data-testid="related-setting-locked"[^>]*data-target="costs-workers-ai"/);
    assert.doesNotMatch(modHtml, /href="\/costs/);
    // Moderator CAN access caption-budget and categorize-settings
    assert.match(modHtml, /data-testid="related-setting-link"[^>]*data-target="caption-budget"/);

    // Review-only role on review-settings cannot open any other route: every target is plain text
    const reviewerHtml = render('review-settings', 'content_reviewer');
    assert.doesNotMatch(reviewerHtml, /data-testid="related-setting-link"/);
    assert.match(reviewerHtml, /data-testid="related-setting-locked"[^>]*data-target="review-alerts-rota"/);
    assert.equal(canAccessSetting(SETTINGS_REGISTRY['review-settings'], navAccessFor('content_reviewer')), true);
    assert.equal(canAccessSetting(SETTINGS_REGISTRY['review-alerts-rota'], navAccessFor('content_reviewer')), false);
  });

  it('flips directional arrows in Arabic (RTL) and uses Arabic glossary wording', () => {
    const enHtml = render('ai-moderation-caps', 'super_admin', 'en');
    assert.match(enHtml, /data-testid="related-setting-arrow" data-rtl="false"/);
    assert.doesNotMatch(enHtml, /scaleX\(-1\)/);

    const arHtml = render('ai-moderation-caps', 'super_admin', 'ar');
    assert.match(arHtml, /data-testid="related-setting-arrow" data-rtl="true"/);
    assert.match(arHtml, /transform:scaleX\(-1\)/);
    assert.match(arHtml, /الإعدادات المرتبطة/);
  });
});

describe('i18n completeness and glossary compliance', () => {
  it('translates every setting label and relation kind in both English and Arabic without فيديو', () => {
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');

    for (const def of Object.values(SETTINGS_REGISTRY)) {
      const enLabel = tEn(def.labelKey);
      const arLabel = tAr(def.labelKey);
      assert.ok(enLabel && enLabel !== def.labelKey, `Missing en translation for ${def.labelKey}`);
      assert.ok(arLabel && arLabel !== def.labelKey, `Missing ar translation for ${def.labelKey}`);
      assert.doesNotMatch(arLabel, /فيديو/, `Arabic label must use مرئي/مرئيات, not فيديو: ${def.labelKey}`);
    }

    const arBlock = JSON.stringify(ar.relatedSettings);
    assert.doesNotMatch(arBlock, /فيديو/, 'relatedSettings Arabic strings must never contain فيديو');
    assert.deepEqual(Object.keys(en.relatedSettings.items).sort(), Object.keys(ar.relatedSettings.items).sort());
    assert.deepEqual(Object.keys(en.relatedSettings.kinds).sort(), Object.keys(ar.relatedSettings.kinds).sort());
  });
});

describe('one related list for a card that holds several settings', () => {
  it('joins the relations of every setting, each target once, never one of the card\'s own', () => {
    const ids: SettingId[] = ['caption-translation', 'caption-deepl'];
    const merged = getRelatedSettingsFor(ids);
    const targets = merged.map((r) => r.target.id);
    assert.equal(new Set(targets).size, targets.length, 'no target twice');
    for (const id of ids) assert.ok(!targets.includes(id), `no link to ${id}, which is on the same card`);
    for (const id of ids) {
      for (const r of getRelatedSettings(id)) {
        if (!ids.includes(r.target.id)) assert.ok(targets.includes(r.target.id), `${id} → ${r.target.id} is kept`);
      }
    }
    // The first setting's kind wins for a target both relate to
    const first = new Map(getRelatedSettings('caption-translation').map((r) => [r.target.id, r.kind]));
    for (const r of merged) if (first.has(r.target.id)) assert.equal(r.kind, first.get(r.target.id));
  });

  it('with one id it is that setting\'s own list', () => {
    assert.deepEqual(getRelatedSettingsFor(['caption-budget']), getRelatedSettings('caption-budget').filter((r) => r.target.id !== 'caption-budget'));
  });
});
