/**
 * Hidden tiers (owner, 2026-11-19; wiki AUN-TIER-REQUESTS O37 follow-up). On the Tiers page an existing
 * tier's Hidden switch acts at once with Undo, is audited, and marks the tier "Hidden" on its card and in
 * the rank list. A hidden tier has no "Set as default"; the default tier's switch is off and disabled. Admins
 * still list a hidden tier and can give it (invite picker, user page).
 *
 * Its own throwaway tier only (deleted and purged afterwards, the purge checked), in one project: nothing
 * site-wide changes.
 */
import { test, expect } from './support/fixtures';
import { adminApi } from './support/api';
import { LOCAL_STACK, RUN_TAG, storageStatePath } from './support/env';
import { runFullRestorablePurge, stackSql } from './support/local-stack';
import { selectOption } from './support/ui';

interface Choices { items: { id: string; hidden?: boolean }[]; defaultTierId?: string }
const choices = async () => (await adminApi<Choices>('/api/content/creator-tiers?counts=0')).body.result;
let tierId = '';

test.describe.configure({ mode: 'serial' });

test.describe('hidden tiers', () => {
  test.use({ storageState: storageStatePath('admin') });

  test.beforeAll(async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'One project: the spec owns one throwaway tier');
    const created = await adminApi<{ tier: { id: string } }>('/api/content/creator-tiers', {
      method: 'POST',
      body: JSON.stringify({ name: `E2E hidden ${RUN_TAG} ${Date.now().toString(36)}`, nameAr: 'مخفية اختبار', description: 'E2E hidden tier', descriptionAr: 'فئة مخفية للاختبار', perHour: 1, perDay: 2, maxConcurrent: 1, maxChannels: 1, requestable: true }),
    });
    expect(created.status).toBeLessThan(300);
    tierId = created.body.result?.tier.id ?? '';
    expect(tierId).toBeTruthy();
  });

  // Deletes its tier and purges it now: "Delete permanently" only marks it for the next restorable purge pass,
  // so the spec runs one whole pass itself and checks the row is gone (a pass already open when it asked has
  // run its tier step before)
  test.afterAll(async () => {
    if (!tierId) return;
    const deleted = await adminApi(`/api/content/creator-tiers/${tierId}`, { method: 'DELETE', body: JSON.stringify({ reason: 'e2e cleanup' }) });
    expect(deleted.status, 'tier deleted').toBeLessThan(300);
    const purge = await adminApi(`/api/trash/creator-tier/${tierId}/purge`, { method: 'POST' });
    expect(purge.status, 'tier purge requested').toBeLessThan(300);
    if (!LOCAL_STACK) return;
    await runFullRestorablePurge();
    expect(await stackSql('al-ummah-now-search', `SELECT id FROM creator_tiers WHERE id = '${tierId.replace(/[^A-Za-z0-9_-]/g, '')}'`), 'tier purged').toEqual([]);
  });

  test('TH-01 the Hidden switch acts at once with Undo, is audited, and marks the tier', async ({ page }) => {
    await page.goto(`/tiers#tier-${tierId}`);
    const toggle = page.getByTestId(`tier-${tierId}-hidden`);
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId(`tier-${tierId}-hidden-help`)).toContainText('Only people on this tier see it on the Upgrade page');
    await toggle.check();
    await expect(page.getByTestId('undo-toast')).toContainText('is hidden');
    await expect(page.getByTestId(`tier-${tierId}-hidden-chip`)).toHaveText('Hidden');
    await expect(page.getByTestId(`tiers-rank-${tierId}-hidden`)).toHaveText('Hidden');
    await expect(page.getByTestId(`tier-${tierId}-set-default`)).toHaveCount(0);
    await expect.poll(async () => (await choices())?.items.find((t) => t.id === tierId)?.hidden).toBe(true);
    // Audited: the tier's change log names the field
    await expect(page.getByTestId('tiers-audit')).toContainText('Hidden');
    // Undo puts it back
    await page.getByTestId('undo-toast-undo').click();
    await expect(page.getByTestId('undo-toast')).toHaveAttribute('data-status', 'undone');
    await expect.poll(async () => (await choices())?.items.find((t) => t.id === tierId)?.hidden).toBe(false);
    await page.reload();
    await expect(page.getByTestId(`tier-${tierId}-hidden-chip`)).toHaveCount(0);
  });

  test('TH-02 the default tier cannot be hidden (switch disabled, server 409); admins still list and give a hidden tier', async ({ page }) => {
    const current = await choices();
    const defaultId = current?.defaultTierId ?? 'member';
    await page.goto(`/tiers#tier-${defaultId}`);
    await expect(page.getByTestId(`tier-${defaultId}-hidden`)).toBeDisabled();
    await expect(page.getByTestId(`tier-${defaultId}-hidden-help`)).toContainText('The default tier is always shown');
    const refused = await adminApi(`/api/content/creator-tiers/${defaultId}`, { method: 'PUT', body: JSON.stringify({ hidden: true }) });
    expect(refused.status).toBe(409);
    // Hidden, still listed for admins and in the invite picker (marked)
    const hide = await adminApi(`/api/content/creator-tiers/${tierId}`, { method: 'PUT', body: JSON.stringify({ hidden: true }) });
    expect(hide.status).toBeLessThan(300);
    expect((await choices())?.items.some((t) => t.id === tierId && t.hidden)).toBe(true);
    await page.goto('/users/invites/new');
    await expect(selectOption(page.getByTestId('invite-plan'), tierId)).toContainText('(Hidden)');
    // The link's days are a text field in the page's digits (Arabic: ١٤), typed in either digit set
    await expect(page.getByTestId('invite-days')).toHaveValue('14');
    await page.getByTestId('invite-days').fill('٣٠');
    await page.getByTestId('invite-days').blur();
    await expect(page.getByTestId('invite-days')).toHaveValue('30');
  });

  test('TH-03 live and what it includes are saved and read back (wiki E17 §3.2)', async ({ page }) => {
    await page.goto(`/tiers#tier-${tierId}`);
    await page.getByTestId(`tier-${tierId}-open`).click();
    await page.getByTestId(`tier-${tierId}-liveAllowed`).check();
    for (const field of ['liveChat', 'livePremieres', 'liveEvents']) await expect(page.getByTestId(`tier-${tierId}-${field}`)).toBeChecked();
    await page.getByTestId(`tier-${tierId}-liveEvents`).uncheck();
    await page.getByTestId(`tier-${tierId}-save`).click();
    const dialog = page.getByTestId(`tier-${tierId}-confirm-dialog`);
    await expect(dialog).toContainText('No event tags.');
    await page.getByTestId(`tier-${tierId}-confirm-confirm`).click();
    await expect(page.getByTestId(`tier-${tierId}-dialog`)).toHaveCount(0);
    await expect(page.getByTestId(`tier-${tierId}-notice`)).toHaveText('Tier saved.');
    await page.reload();
    await expect(page.getByTestId(`tier-${tierId}-effect`)).toContainText('No event tags.');
    await page.getByTestId(`tier-${tierId}-open`).click();
    await expect(page.getByTestId(`tier-${tierId}-liveChat`)).toBeChecked();
    await expect(page.getByTestId(`tier-${tierId}-liveEvents`)).not.toBeChecked();
  });
});
