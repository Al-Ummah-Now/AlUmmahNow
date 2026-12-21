/**
 * Agent access in the videos admin (wiki AUN-AGENTS §6.4, §8.3): the tier editor's agent fields and
 * effect sentence, the user page's override, the block list, usage per app and URL pulls; every
 * string in English and Arabic.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { AGENT_DEFAULT_LIMITS, DEFAULT_CREATOR_TIER, DEFAULT_UNLIMITED_TIER, type CreatorTier } from '@al-ummah/shared-types';
import { tierEffect, tierToForm, validateTierForm } from '../src/lib/creator-tiers';
import { htmlWithOpen } from './support/dom';
import { createTranslator } from '../src/i18n/translate';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { TierEditor } from '../src/components/creators/TierEditor';
import { AgentAccessControls } from '../src/components/agents/AgentAccessControls';
import { AgentBlocksView } from '../src/components/agents/AgentBlocksView';
import { AgentUsageTable } from '../src/components/agents/AgentUsageTable';
import { AgentPullsTable } from '../src/components/agents/AgentPullsTable';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const tEn = createTranslator('en');
const tAr = createTranslator('ar');
const CREATOR: CreatorTier = { ...DEFAULT_CREATOR_TIER, perHour: 300, perDay: 2000, maxConcurrent: 20, maxChannels: 3, captionMinutesMonth: 0, updatedAt: null, updatedBy: null };
const UNLIMITED: CreatorTier = { ...DEFAULT_UNLIMITED_TIER, updatedAt: null, updatedBy: null };
const ok = async () => ({ ok: true as const, data: null });
const tierActions = { save: ok, remove: ok };

function el<P extends object>(component: (props: P) => unknown, props: P): React.ReactElement {
  return React.createElement(component as unknown as React.FC<P>, props);
}
function render(element: React.ReactElement, locale: 'en' | 'ar' = 'en'): string {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'light' }, element) as never);
}

describe('tier agent access', () => {
  it('is off on a new tier and on tiers saved before it; its limits start empty (the defaults)', () => {
    const form = tierToForm();
    assert.equal(form.agentAccess, false);
    assert.equal(form.agentRequestsPerMinute, null);
    assert.equal(form.agentWritesPerDay, null);
    assert.equal(tierToForm({ ...CREATOR, agentAccess: true, agentWritesPerDay: 50 }).agentWritesPerDay, 50);
  });

  it('checks the agent limits only while agent access is on, on unlimited tiers too', () => {
    const base = { ...tierToForm(CREATOR), nameAr: 'منشئ', description: 'd', descriptionAr: 'و' };
    assert.deepEqual(validateTierForm({ ...base, agentRequestsPerMinute: 0 }), {}, 'off: not checked');
    assert.equal(validateTierForm({ ...base, agentAccess: true, agentRequestsPerMinute: 0 }).agentRequestsPerMinute?.key, 'creators.errorRange');
    assert.equal(validateTierForm({ ...base, agentAccess: true, agentWritesPerDay: 100_001 }).agentWritesPerDay?.key, 'creators.errorRange');
    assert.deepEqual(validateTierForm({ ...base, agentAccess: true }), {}, 'empty takes the defaults');
    const unlimited = { ...tierToForm(UNLIMITED), nameAr: 'غير محدود', description: 'd', descriptionAr: 'و', agentAccess: true, agentRequestsPerMinute: 0.5 };
    assert.equal(validateTierForm(unlimited).agentRequestsPerMinute?.key, 'creators.errorRange');
  });

  it('the effect sentence states it with the tier’s limits or the defaults, in both languages', () => {
    assert.doesNotMatch(tierEffect(CREATOR, tEn, 'en'), /Agent/);
    assert.match(tierEffect({ ...CREATOR, agentAccess: true }, tEn, 'en'), new RegExp(`up to ${AGENT_DEFAULT_LIMITS.requestsPerMinute} requests a minute and ${AGENT_DEFAULT_LIMITS.writesPerDay} changes a day`));
    assert.match(tierEffect({ ...UNLIMITED, agentAccess: true, agentRequestsPerMinute: 120 }, tEn, 'en'), /up to 120 requests a minute/);
    assert.match(tierEffect({ ...CREATOR, agentAccess: true, agentWritesPerDay: 40 }, tAr, 'ar'), /وصول الوكلاء: .*٤٠/);
  });

  it('the editor shows the switch, and the limit fields only while it is on', async () => {
    const html = await htmlWithOpen(el(TierEditor, { tiers: [{ ...CREATOR, agentAccess: true, agentWritesPerDay: 40 }, UNLIMITED], counts: {}, canManage: true, actions: tierActions }), ['tier-creator-open', 'tier-unlimited-open', 'tier-new-open']);
    const creator = html.slice(html.indexOf('data-testid="tier-card-creator"'), html.indexOf('data-testid="tier-card-unlimited"'));
    assert.match(/<input[^>]*data-testid="tier-creator-agentAccess"[^>]*>/.exec(creator)![0], /checked/);
    assert.match(creator, /data-testid="tier-creator-agentRequestsPerMinute"/);
    assert.match(/<input[^>]*data-testid="tier-creator-agentWritesPerDay"[^>]*>/.exec(creator)![0], /value="40"/);
    assert.match(creator, /Leave empty for the default \(60\)/);
    const unlimited = html.slice(html.indexOf('data-testid="tier-card-unlimited"'), html.indexOf('data-testid="tier-card-new"'));
    assert.match(unlimited, /data-testid="tier-unlimited-agentAccess"/, 'unlimited tiers choose too');
    assert.doesNotMatch(unlimited, /data-testid="tier-unlimited-agentRequestsPerMinute"/);
  });
});

describe('user agent override', () => {
  const access = { allowed: true, via: 'tier' as const, requestsPerMinute: 60, writesPerDay: 500 };
  it('says what the person has and why, with the limits; the form only with creators:manage', async () => {
    const html = await htmlWithOpen(el(AgentAccessControls, { userId: 'u1', override: null, access, canManage: true, save: ok }), ['agent-access-open']);
    assert.match(html, /Their tier includes agent access\./);
    assert.match(html, /Up to 60 requests a minute and 500 changes a day/);
    assert.match(/<input[^>]*data-testid="agent-access-tier"[^>]*>/.exec(html)![0], /checked/);
    assert.match(/<button[^>]*data-testid="agent-access-save"[^>]*>/.exec(html)![0], /disabled/, 'nothing to save yet');
    const readOnly = render(el(AgentAccessControls, { userId: 'u1', override: null, access, canManage: false, save: ok }));
    assert.doesNotMatch(readOnly, /agent-access-form/);
  });

  it('shows an admin’s deny, who set it and why, in Arabic too', async () => {
    const override = { userId: 'u1', override: 'deny' as const, reason: 'abuse', updatedBy: 'admin1', updatedAt: '2026-12-01T10:00:00.000Z' };
    const html = await htmlWithOpen(el(AgentAccessControls, { userId: 'u1', override, access: { ...access, allowed: false, via: 'override_deny' as const }, canManage: true, save: ok }), ['agent-access-open'], 'ar');
    assert.match(html, /غير مسموح/);
    assert.match(html, /أوقفه مشرف لهذا الشخص/);
    assert.match(html, /«abuse»/);
    assert.match(/<input[^>]*data-testid="agent-access-deny"[^>]*>/.exec(html)![0], /checked/);
    assert.doesNotMatch(html, /agent-access-limits/);
  });
});

describe('Operations › Agents', () => {
  it('lists blocks with Unblock, and the block form, only for creators:manage', async () => {
    const blocks = [{ kind: 'domain' as const, target: 'bad.example', by: 'admin1', at: '2026-12-01T10:00:00.000Z', reason: 'spam' }];
    const html = await htmlWithOpen(el(AgentBlocksView, { blocks, canManage: true, setBlock: ok }), ['agent-block-open']);
    assert.match(html, /data-testid="agent-block-row" data-kind="domain"/);
    assert.match(html, />bad\.example</);
    assert.match(html, /data-testid="agent-unblock"/);
    assert.match(html, /data-testid="agent-block-form"/);
    const readOnly = render(el(AgentBlocksView, { blocks, canManage: false, setBlock: ok }));
    assert.doesNotMatch(readOnly, /agent-unblock|agent-block-open/);
    assert.match(render(el(AgentBlocksView, { blocks: [], canManage: false, setBlock: ok })), /No app or domain is blocked\./);
    assert.match(render(el(AgentBlocksView, { blocks: null, canManage: false, setBlock: ok }), 'ar'), /تعذّر تحميل قائمة الحظر/);
  });

  it('a blocked link-shaped app reads as its host, then its path, with the full id in its tooltip', () => {
    const blocks = [{ kind: 'client' as const, target: 'https://tools.example.org/oauth/client.json', by: 'admin1', at: '2026-12-01T10:00:00.000Z', reason: '' }];
    const html = render(el(AgentBlocksView, { blocks, canManage: false, setBlock: ok }));
    // The shared cell: the host on screen, the whole id in its tooltip (never a title= tooltip) and its copy button
    assert.match(html, /class="aun-cell [^"]*"[^>]*data-full="https:\/\/tools\.example\.org\/oauth\/client\.json"[^>]*><span class="aun-cell-text[^"]*" dir="ltr">tools\.example\.org<\/span>/);
    assert.match(html, /popover="manual"[^>]*>.*?https:\/\/tools\.example\.org\/oauth\/client\.json/);
    assert.match(html, /class="aun-copy" aria-label="Copy https:\/\/tools\.example\.org\/oauth\/client\.json"/);
    assert.doesNotMatch(html, /title="https:/);
    assert.match(html, />\/oauth\/client\.json</);
  });

  it('usage names a link-shaped app by its host, marks blocked ones and offers Block on the rest', () => {
    const usage = {
      days: 7,
      clients: [
        { clientId: 'https://claude.example/oauth/client.json', requests: 1200, users: 3, lastDay: 20_790 },
        { clientId: 'aun-cli', requests: 40, users: 1, lastDay: 20_789 },
      ],
    };
    const html = render(el(AgentUsageTable, { usage, blockedClients: ['aun-cli'], canManage: true, setBlock: ok }));
    assert.match(html, />claude\.example</);
    assert.match(html, />\/oauth\/client\.json</);
    assert.equal(html.match(/data-testid="agent-usage-block"/g)?.length, 1, 'no Block on the blocked app');
    assert.match(html, /over the last 7 days/);
    assert.match(render(el(AgentUsageTable, { usage, blockedClients: [], canManage: false, setBlock: ok }), 'ar'), /آخر ٧ أيام/);
  });

  it('pulls show the host and size, never a link; progress while copying; why one failed', () => {
    const base = { userId: 'u1', channelId: 'c1', clientId: 'aun-cli', attempts: 0, errorCode: null, errorDetail: null, createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-02T10:05:00.000Z' };
    const pulls = [
      { ...base, videoId: 'vid1', sourceHost: 'files.example.com', bytes: 500 * 1024 ** 2, stored: 250 * 1024 ** 2, status: 'pulling' as const },
      { ...base, videoId: 'vid2', sourceHost: 'cdn.example.org', bytes: 3 * 1024 ** 3, stored: 0, status: 'failed' as const, attempts: 3, errorCode: 'pull_timeout' },
    ];
    const html = render(el(AgentPullsTable, { pulls, status: null }));
    assert.match(html, /From files\.example\.com, 500 MB/);
    assert.match(html, /50%/);
    assert.match(html, /From cdn\.example\.org, 3 GB/);
    assert.match(html, /The source server was too slow\./);
    assert.match(html, /Attempts: 3/);
    assert.doesNotMatch(html, /https?:\/\/files/);
    const arabic = render(el(AgentPullsTable, { pulls, status: 'failed' }), 'ar');
    assert.match(arabic, /من files\.example\.com، ٥٠٠ ميغابايت/);
    assert.match(arabic, /aria-current="page"[^>]*>فشل</);
  });

  it('every agents string exists in English and Arabic, and the Arabic is Arabic', () => {
    const enKeys = Object.keys(en.agents).sort();
    assert.deepEqual(Object.keys(ar.agents).sort(), enKeys);
    for (const key of enKeys) assert.match((ar.agents as Record<string, string>)[key]!, /[؀-ۿ]/, key);
    for (const key of ['tierAgents', 'helpAgents', 'tierAgentRequests', 'helpAgentRequests', 'tierAgentWrites', 'helpAgentWrites', 'tierAgentDefault', 'effectAgents'] as const) {
      assert.ok(en.creators[key] && ar.creators[key], key);
    }
  });
});
