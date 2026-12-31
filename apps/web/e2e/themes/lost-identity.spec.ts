import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { applyTheme, LANGS, mockApi, MODES, signIn, THEMES, USER_ID } from './harness';

/**
 * The notice that the person no longer acts as the channel or account they chose, because their access
 * ended: on every theme it stays inside the screen, its button can be pressed, and it goes when answered.
 * LOST_SHOTS=<folder> keeps a picture of each.
 */
const SHOTS = process.env.LOST_SHOTS;

async function open(page: Page, lang: string): Promise<void> {
  let lost = true;
  const name = lang === 'ar' ? 'دروس الفقه والسيرة' : 'Lessons in Fiqh and Seerah';
  await page.route('**/api/session', (route) => route.fulfill({
    json: {
      session: {
        user: {
          id: USER_ID, email: 'sweep@example.test', displayName: 'Theme Sweep', channel: null, channels: [],
          ...(lost ? { lostChannel: { id: 'c9', name } } : {}),
        },
        accounts: [{ userId: USER_ID, email: 'sweep@example.test', displayName: 'Theme Sweep', isActive: true, channelsCount: 0 }],
      },
    },
  }));
  // Answering it chooses the own profile, a server action
  page.on('request', (r) => { if (r.method() === 'POST' && r.headers()['next-action']) lost = false; });
  // The account shown before was signed out in another app
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) localStorage.setItem('aun_acting_as', JSON.stringify({ userId: 'gone', channelId: null, name: 'Second Account' }));
    sessionStorage.setItem('seeded', '1');
  });
  await page.goto(`/${lang}`);
}

for (const theme of THEMES) for (const mode of MODES) for (const lang of LANGS) {
  test(`the lost channel and account notices, ${theme} ${mode} ${lang}`, async ({ page, context, baseURL }, info) => {
    await signIn(context, baseURL!);
    await mockApi(page);
    await open(page, lang);
    await applyTheme(page, theme, mode);
    const channel = page.getByTestId('lost-channel-notice');
    const account = page.getByTestId('lost-account-notice');
    await expect(channel).toBeVisible();
    await expect(account).toContainText('Second Account');
    const width = page.viewportSize()!.width;
    for (const notice of [channel, account]) {
      const box = (await notice.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/${mode === 'dark' ? '1-dark' : '2-light'}-${theme}-${lang}-${info.project.name}.png` });
    }
    await account.getByRole('button').click();
    await expect(account).toHaveCount(0);
    await channel.getByRole('button').click();
    await expect(channel).toHaveCount(0);
  });
}
