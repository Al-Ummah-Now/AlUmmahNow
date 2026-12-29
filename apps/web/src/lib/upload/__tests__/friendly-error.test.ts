import { EN_TRANSLATIONS as en, AR_TRANSLATIONS as ar } from '@al-ummah/shared-types';
import { creatorRefusalMessage, formatWait, stopOfRefusal } from '../friendly-error';

describe('friendly creator-tier refusals (never the server text)', () => {
  it('says when the user can upload again, in English and Arabic', () => {
    expect(creatorRefusalMessage(en, { code: 'upload_limit', retryAfter: 23 * 60 })).toBe('Your channel can’t take more videos right now. Try again in 23 minutes.');
    expect(creatorRefusalMessage(en, { code: 'upload_limit', retryAfter: 30 })).toBe('Your channel can’t take more videos right now. Try again in 1 minute.');
    expect(creatorRefusalMessage(en, { code: 'upload_limit', retryAfter: 5 * 3600 })).toBe('Your channel can’t take more videos right now. Try again in 5 hours.');
    expect(creatorRefusalMessage(ar, { code: 'upload_limit', retryAfter: 23 * 60 }, 'ar')).toBe('لا يمكن لقناتك استقبال مرئيات أخرى الآن. أعد المحاولة بعد ٢٣ دقيقة.');
    expect(creatorRefusalMessage(ar, { code: 'upload_limit', retryAfter: 3600 * 2 }, 'ar')).toBe('لا يمكن لقناتك استقبال مرئيات أخرى الآن. أعد المحاولة بعد ساعتين.');
    expect(creatorRefusalMessage(en, { code: 'upload_limit' })).toBe('Your channel can’t take more videos right now.');
  });

  it('never names a limit: a file that is too large, or a plan that is full', () => {
    for (const [t, lang] of [[en, 'en'], [ar, 'ar']] as const) {
      const said = [creatorRefusalMessage(t, { code: 'upload_too_large' }, lang), creatorRefusalMessage(t, { code: 'upload_limit', retryAfter: 60 }, lang)].join(' ');
      expect(said).not.toMatch(/limit|حد /i);
    }
    expect(creatorRefusalMessage(en, { code: 'upload_too_large' })).toBe('This video is too large for your channel. Choose a smaller file.');
  });

  it('a video that is too long is not called too large: a smaller file of the same length would be refused again', () => {
    const long = { code: 'upload_too_large', problem: 'video_too_long' };
    expect(creatorRefusalMessage(en, long)).toBe('This video is too long for your channel. Choose a shorter one.');
    expect(creatorRefusalMessage(ar, long, 'ar')).toBe('هذا المرئي أطول مما تسمح به قناتك. اختر مرئيًا أقصر.');
    expect(stopOfRefusal(long)).toEqual({ reason: 'long' });
    expect(stopOfRefusal({ code: 'upload_too_large', problem: 'file_too_large' })).toEqual({ reason: 'large' });
  });

  it('gives each row its reason', () => {
    expect(stopOfRefusal({ code: 'upload_limit', retryAfter: 60 }, 1000)).toEqual({ reason: 'plan', retryAt: 61_000 });
    expect(stopOfRefusal({ code: 'upload_too_large' })).toEqual({ reason: 'large' });
    expect(stopOfRefusal({ code: 'terms_required' })).toEqual({ reason: 'terms' });
    expect(stopOfRefusal({ code: 'uploads_by_invitation' })).toEqual({ reason: 'account' });
    expect(stopOfRefusal({ code: 'something_else' })).toBeNull();
  });

  it('explains uploads that are off, terms required, and the channel limit', () => {
    expect(creatorRefusalMessage(en, { code: 'uploads_by_invitation' })).toBe("This account can’t upload videos.");
    expect(creatorRefusalMessage(ar, { code: 'uploads_by_invitation' })).toBe('لا يمكن رفع المرئيات من هذا الحساب.');
    expect(creatorRefusalMessage(en, { code: 'terms_required' })).toBe(en.creator.termsRequired);
    expect(creatorRefusalMessage(ar, { code: 'terms_required' })).toBe(ar.creator.termsRequired);
    expect(creatorRefusalMessage(en, { code: 'channel_limit', maxChannels: 3 })).toBe('You can own up to 3 channels');
  });

  it('says a pending deletion of their videos data blocks uploads (#701)', () => {
    expect(creatorRefusalMessage(en, { code: 'videos_account_pending_deletion' })).toBe('Your videos account is scheduled for deletion. Contact support.');
    expect(creatorRefusalMessage(ar, { code: 'videos_account_pending_deletion' })).toBe('حسابك في المرئيات مجدول للحذف. تواصل مع الدعم.');
  });

  it('is null for anything else, so callers show their generic message', () => {
    expect(creatorRefusalMessage(en, { code: 'something_else' })).toBeNull();
    expect(creatorRefusalMessage(en, null)).toBeNull();
  });

  it('rounds waits up to minutes, then hours from 90 minutes', () => {
    expect(formatWait(en, 1)).toBe('1 minute');
    expect(formatWait(en, 89 * 60)).toBe('89 minutes');
    expect(formatWait(en, 90 * 60)).toBe('2 hours');
    expect(formatWait(en, 3600 * 24)).toBe('24 hours');
  });
});
