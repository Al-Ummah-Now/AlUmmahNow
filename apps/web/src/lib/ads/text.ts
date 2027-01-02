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
    report: 'Report this ad',
    close: 'Close',
    loading: 'Loading…',
    notLoaded: 'The form didn’t load. Check your connection and try again.',
    from: 'Who it is from',
    paid: '{sponsor}. It paid for this ad.',
    paidBy: '{sponsor}. Paid for by {paidBy}.',
    own: '{sponsor}. It is our own ad.',
    why: 'Why you see it',
    whyBody: 'Everyone who uses the website in English sees it from {first} to {last}.',
    not: 'What we don’t use',
    notBody: 'Your account, your watch history, your searches and your location.',
    totals: '{sponsor} only gets totals: how many times the ad was shown and opened.',
  },
  ar: {
    label: 'إعلان',
    region: 'إعلان من {sponsor}',
    open: 'فتح',
    newTab: 'يفتح في تبويب جديد',
    menu: 'خيارات هذا الإعلان',
    about: 'عن هذا الإعلان',
    hide: 'إخفاء هذا الإعلان',
    report: 'الإبلاغ عن هذا الإعلان',
    close: 'إغلاق',
    loading: 'جارٍ التحميل…',
    notLoaded: 'لم يُحمَّل النموذج. تحقق من اتصالك وحاول مرة أخرى.',
    from: 'صاحب الإعلان',
    paid: '{sponsor}، وهي الجهة التي دفعت ثمن هذا الإعلان.',
    paidBy: '{sponsor}. والجهة التي دفعت ثمنه: {paidBy}.',
    own: '{sponsor}. وهو إعلان خاص بنا.',
    why: 'لماذا يظهر لك',
    whyBody: 'يظهر لكل من يستخدم الموقع بالعربية من {first} إلى {last}.',
    not: 'ما لا نستخدمه',
    notBody: 'حسابك وسجل مشاهدتك وعمليات بحثك وموقعك.',
    totals: 'لا يصل إلى {sponsor} إلا المجموع: كم مرة ظهر الإعلان وكم مرة فُتح.',
  },
} as const;

export type AdCardText = { readonly [K in keyof (typeof TEXT)['en']]: string };

/** A long domain loses its front, never its end: the end says whose page it is */
export const DOMAIN_LETTERS = 30;
export const endOfDomain = (domain: string): string => (domain.length > DOMAIN_LETTERS ? `…${domain.slice(1 - DOMAIN_LETTERS)}` : domain);

export const adCardText = (lang: AdLanguage): AdCardText => TEXT[lang];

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
    { title: t.not, body: ad.sponsor.kind === 'own' ? t.notBody : `${t.notBody} ${fillTemplate(lang, t.totals, { sponsor })}` },
  ];
}
