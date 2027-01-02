import type { AdLanguage } from '@al-ummah/shared-types';

/** The words of "Report this ad". Apart from the card's: they are loaded with the form, when somebody opens it. */
const REPORT = {
  en: {
    title: 'Report this ad',
    question: 'What is wrong with it?',
    note: 'Tell us what is wrong',
    trap: 'Leave this empty',
    kept: 'We don’t keep your name, account or address with the report.',
    send: 'Send report',
    sending: 'Sending…',
    cancel: 'Cancel',
    close: 'Close',
    home: 'Back to Home',
    sent: 'Report sent. Thank you. Our team will look at it.',
    problems: {
      reason: 'Choose what is wrong.',
      note: 'Write what is wrong.',
      rate_limited: 'We can’t take another report from here right now. Try again later.',
      human_check: 'We couldn’t confirm that you are a person. Try again.',
      unavailable: 'Reports can’t be sent right now. Try again in a while.',
      network: 'We couldn’t reach the server. Check your connection and try again.',
      failed: 'The report wasn’t sent. Try again.',
    },
  },
  ar: {
    title: 'الإبلاغ عن هذا الإعلان',
    question: 'ما المشكلة فيه؟',
    note: 'اكتب لنا ما المشكلة',
    trap: 'اترك هذا الحقل فارغًا',
    kept: 'لا نحفظ اسمك ولا حسابك ولا عنوانك مع البلاغ.',
    send: 'إرسال البلاغ',
    sending: 'جارٍ الإرسال…',
    cancel: 'إلغاء',
    close: 'إغلاق',
    home: 'العودة إلى الرئيسية',
    sent: 'أُرسل البلاغ. شكرًا لك. سينظر فيه فريقنا.',
    problems: {
      reason: 'اختر المشكلة.',
      note: 'اكتب ما المشكلة.',
      rate_limited: 'لا يمكننا استلام بلاغ آخر من هنا الآن. حاول لاحقًا.',
      human_check: 'لم نتمكن من التأكد من أنك إنسان. حاول مرة أخرى.',
      unavailable: 'لا يمكن إرسال البلاغات الآن. حاول بعد قليل.',
      network: 'تعذّر الوصول إلى الخادم. تحقق من اتصالك وحاول مرة أخرى.',
      failed: 'لم يُرسل البلاغ. حاول مرة أخرى.',
    },
  },
} as const;

type Words<T> = { readonly [K in keyof T]: T[K] extends string ? string : Words<T[K]> };
export const adReportText = (lang: AdLanguage): Words<(typeof REPORT)['en']> => REPORT[lang];
