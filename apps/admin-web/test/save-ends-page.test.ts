/**
 * Owner 2026-12-20: "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE." Every page of
 * the admin ends at its one Save. The check reads the source (scripts/ui/save-ends-page.cjs); a page that needs more
 * than one form gets tabs (nav-model.ts SUB_PAGES), and a form for one item opens in a dialog (FormDialog).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

type Check = (typescript: typeof ts, app: { src: string; oneOffForms?: Record<string, string> }) => { violations: string[]; saves: number };
// eslint-disable-next-line @typescript-eslint/no-require-imports -- shared with the web app's Jest test, outside both projects
const { checkSaveEndsPage } = require('../../../scripts/ui/save-ends-page.cjs') as { checkSaveEndsPage: Check };

const src = join(__dirname, '../src');

/** Submits that are not a page's Save, and why. A new one needs its reason here. */
const oneOffForms: Record<string, string> = {
  'app/(protected)/analytics/web-vitals/page.tsx': 'filter',
  'app/(protected)/audit/AuditFilters.tsx': 'filter',
  'app/(protected)/auth-requests/page.tsx': 'search',
  'app/(protected)/category-suggestions/page.tsx': 'filter',
  'app/(protected)/channels/[id]/ChannelTeamPanel.tsx': 'adds a channel team member',
  'app/(protected)/contact/ContactFilterBar.tsx': 'filter',
  'app/(protected)/contact/[id]/ContactActions.tsx': 'sends a reply or a note',
  'app/(protected)/discovery/DiscoveryAdmin.tsx': 'shows a preview',
  'app/(protected)/errors/ErrorFilterBar.tsx': 'filter',
  'app/(protected)/errors/[id]/ErrorGroupActions.tsx': 'adds a note',
  'app/(protected)/media/TranscodeTroubleshooting.tsx': 'loads logs',
  'app/(protected)/media/backfill/NewRun.tsx': 'estimates a run',
  'app/(protected)/moderation/FilterBar.tsx': 'filter',
  'app/(protected)/moderation/ai/page.tsx': 'filter',
  'app/(protected)/moderation/csam/[id]/CaseActions.tsx': 'one step of a case',
  'app/(protected)/moderation/review/[id]/FlagAnswerButtons.tsx': 'says why one answer was given',
  'app/(protected)/moderation/review/[id]/MissedFlags.tsx': 'adds one thing the check missed',
  'app/(protected)/newsletter/subscribers/page.tsx': 'search',
  'app/(protected)/operations/abuse/page.tsx': 'filter',
  'app/(protected)/operations/shorts-jobs/page.tsx': 'filter',
  'app/(protected)/platform-settings/PlatformCredentialsSetting.tsx': 'saves in a dialog',
  'app/(protected)/release-notes/ReleaseNotes.tsx': 'search',
  'app/(protected)/site-theme/builder/ThemeLibrary.tsx': 'copies a theme',
  'app/access-denied/page.tsx': 'signs out',
  'components/AccountMenu.tsx': 'signs out',
  'components/PasskeyNeeded.tsx': 'signs in again',
  'components/captions/DeeplKeyPanel.tsx': 'Test key and Remove follow Save key in its row (#2629)',
  'components/app-config/DryRun.tsx': 'checks an app version',
  'components/auth-requests/UserAuthRequestsPanel.tsx': 'search',
  'components/content/FilterForm.tsx': 'filter',
  'components/content/shorts-jobs.tsx': 'starts jobs',
  'components/live/LiveStreamingView.tsx': 'compares a period',
  'components/localized/TranslateMissing.tsx': 'suggests a translation',
  'components/payments/SubscriptionActions.tsx': 'cancels or refunds one subscription',
  'components/settings/SettingsPage.tsx': 'the shared Save itself',
  'components/sites/SiteDomainsPanel.tsx': 'adds a domain',
  'components/workflows/RequestActions.tsx': 'decides one request',
};

test('every admin page ends at its Save', () => {
  const { violations, saves } = checkSaveEndsPage(ts, { src, oneOffForms });
  assert.deepEqual(violations, []);
  assert.ok(saves > 40, `only ${saves} Saves found: is the check still reading the pages?`);
});

/** What the check says about one made-up app */
function check(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'save-ends-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return checkSaveEndsPage(ts, { src: dir }).violations;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the check: a card below Save, in the page or around a component that ends in one, fails', () => {
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <div><PageSave><button type="submit" /></PageSave><History /></div>;' }), ['a.tsx:1 renders below the Save at a.tsx:1']);
  const form = 'export function Form() { return <form><Field /><PageSave /></form>; }';
  assert.equal(check({ 'form.tsx': form, 'page.tsx': "import { Form } from './form';\nexport default function Page() { return <main><Form /><table /></main>; }" }).length, 1);
  assert.deepEqual(check({ 'form.tsx': form, 'page.tsx': "import { Form } from './form';\nexport default function Page() { return <main><table /><Form /></main>; }" }), []);
});

test('the check: a Save per row, and a submit outside PageSave, fail', () => {
  assert.equal(check({ 'a.tsx': 'export const A = () => <ul>{rows.map((r) => <li key={r}><PageSave /></li>)}</ul>;' }).length, 1);
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <form><button type="submit" /></form>;' }), ['a.tsx:1 has a Save outside <PageSave>']);
  assert.equal(check({ 'a.tsx': 'export const A = () => <div><button data-testid="limits-save" /></div>;' }).length, 1);
  assert.equal(check({ 'a.tsx': 'export const A = () => <div><Button onClick={handlePublish}>x</Button><ul /></div>;' }).length, 1);
  assert.equal(check({ 'a.tsx': "export const A = () => <div><button onClick={() => void save('draft')} /></div>;" }).length, 1);
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <div><button onClick={() => void save()} data-testid="copy-retry" /></div>;' }), []);
});

test('the check: a button after Save in its own row fails, one before it does not', () => {
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <PageSave><button type="submit" /><button onClick={exportFile} /></PageSave>;' }), ['a.tsx:1 comes after Save in its row']);
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <PageSave><button onClick={undo} /><button type="submit" /></PageSave>;' }), []);
});

test('the check: dialogs, screen-reader text and the other tabs do not count as below Save', () => {
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <div><PageSave />{dialog}<ConfirmDialog /><p className="sr-only">x</p></div>;' }), []);
  assert.deepEqual(check({ 'a.tsx': "export const A = ({ tab }) => <div>{tab === 'a' && <PageSave />}{tab === 'b' && <table />}</div>;" }), []);
  assert.deepEqual(check({ 'a.tsx': 'export const A = ({ creating }) => <div>{creating ? <PageSave /> : <ul />}{!creating && <table />}</div>;' }), []);
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <Tabs><TabsContent value="a"><PageSave /></TabsContent><TabsContent value="b"><table /></TabsContent></Tabs>;' }), []);
  assert.deepEqual(check({ 'a.tsx': 'export const A = () => <div><EditorDialog><PageSave /></EditorDialog><table /></div>;' }), []);
});
