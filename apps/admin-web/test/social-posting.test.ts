/**
 * Social posting admin page (wiki AUN-SOCIAL, SOC-1): every admin role sees it in the Site group, and every
 * network, delivery status and account status the API returns has a label in English and Arabic.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatMoney, SOCIAL_NETWORKS, STUDIO_AR } from '@al-ummah/shared-types';
import { primaryButtonClass, fieldInvalidClass } from '../src/components/ui';
import { xCapFieldState } from '../src/app/(protected)/social/x-cap';
import { visibleItems, type NavAccess } from '../src/components/shell/nav-model';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';

const moderator: NavAccess = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, ops: false };

describe('social posting admin page', () => {
  it('is in the Site group for every admin role (reading is open; saving needs settings:manage)', () => {
    const item = visibleItems(moderator).find((i) => i.href === '/social');
    assert.ok(item);
    assert.equal(item.group, 'site');
    assert.equal(en.nav.socialPosting, 'Social posting');
    assert.ok(ar.nav.socialPosting);
  });

  it('labels every network and status in both languages', () => {
    for (const messages of [en, ar]) {
      for (const n of SOCIAL_NETWORKS) assert.ok(messages.socialPosting.networks[n], n);
      for (const s of ['sent', 'queued', 'sending', 'failed', 'blocked', 'cancelled'] as const) assert.ok(messages.socialPosting.statuses[s], s);
      for (const s of ['active', 'needs_reconnect', 'revoked', 'suspended'] as const) assert.ok(messages.socialPosting.accountStatuses[s], s);
    }
  });

  it('fills the spend and history templates', () => {
    const t = createTranslator('en');
    assert.equal(t('socialPosting.xSpend', { month: '2026-11', cost: '$0.20', posts: '1', cap: '$5.00' }), '2026-11: $0.20 spent on 1 posts (cap $5.00)');
    const tar = createTranslator('ar');
    assert.match(tar('socialPosting.historyCredentials', { date: 'd', network: 'X', action: 'حُفظ', actor: 'a' }), /حُفظ إعداد X/);
  });

  it('the X cap field is invalid out of range and after a refusal, until it changes (#2433)', () => {
    assert.deepEqual(xCapFieldState('120', 400, null), { valid: true, invalid: false, shownMax: 400 });
    assert.deepEqual(xCapFieldState('1500', 400, null), { valid: false, invalid: true, shownMax: 400 });
    for (const text of ['', ' ', 'abc', '-1']) assert.equal(xCapFieldState(text, 400, null).invalid, true, JSON.stringify(text));
    assert.equal(xCapFieldState('0', 400, null).valid, true, 'zero pauses posting, and is allowed');
    // Refused by the server (the budget dropped since the page loaded): invalid, naming the server's ceiling
    assert.deepEqual(xCapFieldState('300', 400, 250), { valid: true, invalid: true, shownMax: 250 });
  });

  it('shows the invalid state: invalid border, a message tied by aria-describedby, and focus back after a refusal', () => {
    const src = readFileSync(new URL('../src/app/(protected)/social/SocialPostingView.tsx', import.meta.url), 'utf8');
    assert.match(src, /aria-invalid=\{capInvalid \|\| undefined\}/);
    assert.match(src, /\$\{capInvalid \? ` \$\{fieldInvalidClass\}` : ''\}/);
    assert.match(src, /aria-describedby=\{capInvalid \? `\$\{ids\}-cap-error \$\{ids\}-cap-hint`/);
    assert.match(src, /id=\{`\$\{ids\}-cap-error`\}[^>]*data-testid="social-x-cap-error"/);
    assert.match(src, /setCapRefusedMax\(result\.maxUsd \?\? capMax\);\s*\/\/[^\n]*\n\s*document\.getElementById\(`\$\{ids\}-cap`\)\?\.focus\(\)/);
    assert.match(fieldInvalidClass, /border-invalid-border/);
  });

  it('a disabled primary button looks disabled (Save with nothing to save, or a refused value)', () => {
    for (const cls of ['disabled:opacity-50', 'disabled:cursor-not-allowed', 'disabled:hover:bg-accent']) assert.ok(primaryButtonClass.split(' ').includes(cls), cls);
  });

  it('the cap message names the range in both languages, Arabic in Arabic-Indic digits, ungrouped', () => {
    const usd = (locale: string, v: number) => formatMoney(locale, v, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
    const t = createTranslator('en');
    assert.match(t('socialPosting.xCapInvalid', { zero: usd('en', 0), max: usd('en', 1500) }), /^Enter an amount from \$0\.00 to \$1,500\.00\.$/);
    const tar = createTranslator('ar');
    const ar1500 = tar('socialPosting.xCapInvalid', { zero: usd('ar', 0), max: usd('ar', 1500) });
    assert.match(ar1500, /١٥٠٠/);
    assert.doesNotMatch(ar1500, /[0-9]/, 'no Latin digits');
    assert.doesNotMatch(ar1500, /١[٬,]٥٠٠/, 'not grouped');
  });

  it('the Arabic social copy names X as «إكس», never a Latin X (#2433)', () => {
    const strings: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === 'string') strings.push(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(ar.socialPosting);
    walk(STUDIO_AR.social);
    strings.push(ar.relatedSettings.items.socialSwitches, ar.needsActionCopy.titles.xBudgetSpent);
    for (const text of strings) assert.doesNotMatch(text, /(^|[^A-Za-z{_])X($|[^A-Za-z}_])/, text);
    assert.equal(ar.socialPosting.networks.x, 'إكس');
    assert.match(ar.socialPosting.xCapTitle, /منصة إكس/);
  });
});
