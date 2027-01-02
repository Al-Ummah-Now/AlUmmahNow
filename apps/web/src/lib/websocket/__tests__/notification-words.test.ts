/** Every kind of notice has its words by its own name (notification-text.ts textNamesOf), in the page and in the push worker. */
import { NOTIFICATION_KEYS } from '@al-ummah/shared-types';
import { getTranslations } from '@/lib/i18n/utils/getTranslations';
import { NOTIFICATION_CENTER_KEYS } from '@/lib/notifications/render';
import { notificationTemplates } from '@/lib/push/templates';
import type { NotificationEvent } from '@/interfaces/websocket';
import { resolveNotificationText, textNamesOf } from '../notification-text';

const event = (notificationKey: string, rest: object = {}) => ({ type: 'notification', notificationId: 'n', userId: 'u', notificationType: 'system', notificationKey, ...rest }) as unknown as NotificationEvent;

describe.each(['en', 'ar'] as const)('words in %s', (lang) => {
  const t = getTranslations(lang);
  it.each([...NOTIFICATION_KEYS])('%s', (key) => {
    expect(NOTIFICATION_CENTER_KEYS).toContain(key);
    const { title, message } = notificationTemplates(t)[key];
    expect([title, message].every((text) => typeof text === 'string' && text.length > 3)).toBe(true);
    if (key === 'accountWarning' || key === 'uploadReady' || key === 'uploadFailed') return;
    const names = textNamesOf(key);
    expect([title, message]).toEqual([t.notifications.realtime[names.title], t.notifications.realtime[names.message]]);
  });
  it('a kind that this page does not know yet reads as its type, or as it was written', () => {
    expect(resolveNotificationText(event('somethingNew'), t, lang)).toEqual({ title: t.notifications.systemNotification, message: '' });
    expect(resolveNotificationText(event('somethingNew', { title: 'A', message: 'B' }), t, lang)).toEqual({ title: 'A', message: 'B' });
  });
});

it('two kinds have the title of another one', () => {
  expect(textNamesOf('channelMovedOutByTeamWithReason')).toEqual({ title: 'channelMovedOutByTeamTitle', message: 'channelMovedOutByTeamWithReasonMessage' });
  expect(textNamesOf('blurPictureBlurredAsk')).toEqual({ title: 'blurPictureBlurredTitle', message: 'blurPictureBlurredAskMessage' });
});

it('blurred after it was shown: it does not "stay", and only who may ask once more reads that', () => {
  const said = (key: string, lang: 'en' | 'ar') => resolveNotificationText(event(key, { params: { videoTitle: 'T' } }), getTranslations(lang), lang).message;
  expect(said('blurPictureBlurred', 'en')).toBe('We looked at your picture again, and it is blurred now. You can use another picture at any time.');
  expect(said('blurPictureBlurredAsk', 'en')).toContain('ask us once more');
  expect(said('blurPictureBlurredAsk', 'ar')).toContain('مرة واحدة أخرى');
  for (const key of ['blurPictureBlurred', 'blurPictureBlurredAsk', 'blurVideoBlurred']) {
    expect(said(key, 'en')).not.toMatch(/stay/);
    expect(said(key, 'ar')).not.toMatch(/تبقى|يبقى/);
  }
  expect(said('blurVideoBlurred', 'ar')).toContain('«T»');
});
