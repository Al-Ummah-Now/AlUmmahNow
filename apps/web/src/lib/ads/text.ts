import { adWindowDays, dateTimeFormat, fillTemplate, type AdItem, type AdLanguage } from '@al-ummah/shared-types';

/** The card's words. Arabic has no Latin letters or ASCII digits outside placeholders; an ad's own texts come from the server. */
const TEXT = {
  en: {
    label: 'Ad',
    region: 'Ad from {sponsor}',
    open: 'Open',
    newTab: 'opens in a new tab',
    menu: 'Options for this ad',
    about: 'About this ad',
    hide: 'Hide this ad',
    from: 'Who it is from',
    paid: '{sponsor}. It paid for this ad.',
    paidBy: '{sponsor}. Paid for by {paidBy}.',
    own: '{sponsor}. It is our own ad.',
    why: 'Why you see it',
    whyBody: 'Everyone who uses the website in English sees it from {first} to {last}.',
    not: 'What we don’t use',
    notBody: 'Your account, your watch history, your searches and your location.',
  },
  ar: {
    label: 'إعلان',
    region: 'إعلان من {sponsor}',
    open: 'فتح',
    newTab: 'يفتح في تبويب جديد',
    menu: 'خيارات هذا الإعلان',
    about: 'عن هذا الإعلان',
    hide: 'إخفاء هذا الإعلان',
    from: 'صاحب الإعلان',
    paid: '{sponsor}، وهي الجهة التي دفعت ثمن هذا الإعلان.',
    paidBy: '{sponsor}. والجهة التي دفعت ثمنه: {paidBy}.',
    own: '{sponsor}. وهو إعلان خاص بنا.',
    why: 'لماذا يظهر لك',
    whyBody: 'يظهر لكل من يستخدم الموقع بالعربية من {first} إلى {last}.',
    not: 'ما لا نستخدمه',
    notBody: 'حسابك وسجل مشاهدتك وعمليات بحثك وموقعك.',
  },
} as const;

export type AdCardText = { readonly [K in keyof (typeof TEXT)['en']]: string };

/** A long domain loses its front, never its end: the end says whose page it is */
export const DOMAIN_LETTERS = 30;
export const endOfDomain = (domain: string): string => (domain.length > DOMAIN_LETTERS ? `…${domain.slice(1 - DOMAIN_LETTERS)}` : domain);

export const adCardText = (lang: AdLanguage): AdCardText => TEXT[lang];

const REPORT = {
  en: {
    title: 'Report this ad',
    question: 'What is wrong with it?',
    note: 'Tell us what is wrong',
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

/** The first and last day it shows, as the admin chose them (US Eastern days). The year is named only when they differ in it. */
export function adDays(ad: Pick<AdItem, 'startsAt' | 'endsAt'>, lang: AdLanguage): { first: string; last: string } {
  const { firstDay, lastDay } = adWindowDays(ad.startsAt, ad.endsAt);
  const format = dateTimeFormat(lang, { day: 'numeric', month: 'long', timeZone: 'UTC', ...(firstDay.slice(0, 4) === lastDay.slice(0, 4) ? {} : { year: 'numeric' }) });
  const day = (value: string) => format.format(Date.parse(`${value}T00:00:00Z`));
  return { first: day(firstDay), last: day(lastDay) };
}

export function aboutAd(ad: AdItem, lang: AdLanguage): { title: string; body: string }[] {
  const t = TEXT[lang];
  const sponsor = ad.sponsor.name;
  return [
    { title: t.from, body: ad.paidBy ? fillTemplate(lang, t.paidBy, { sponsor, paidBy: ad.paidBy }) : fillTemplate(lang, ad.sponsor.kind === 'own' ? t.own : t.paid, { sponsor }) },
    { title: t.why, body: fillTemplate(lang, t.whyBody, adDays(ad, lang)) },
    { title: t.not, body: t.notBody },
  ];
}
