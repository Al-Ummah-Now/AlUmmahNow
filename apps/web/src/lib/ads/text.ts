import type { AdItem, AdLanguage } from '@al-ummah/shared-types';

/** The card's words. Arabic has no Latin letters or ASCII digits outside placeholders; an ad's own texts come from the server. */
const TEXT = {
  en: {
    label: 'Ad',
    region: 'Ad from {sponsor}',
    newTab: 'opens in a new tab',
    menu: 'Options for this ad',
    about: 'About this ad',
    hide: 'Hide this ad',
    report: 'Report this ad',
    close: 'Close',
    loading: 'Loading…',
    notLoaded: 'The form didn’t load. Check your connection and try again.',
    from: 'Who it is from',
    why: 'Why you see it',
    whyBody: 'Everyone sees the same ads. They are not chosen for you.',
    not: 'What we don’t use',
    notBody: 'Your account, your watch history, your searches and your location.',
    totals: 'We only count totals: how many times the ad was shown and opened.',
  },
  ar: {
    label: 'إعلان',
    region: 'إعلان من {sponsor}',
    newTab: 'يفتح في تبويب جديد',
    menu: 'خيارات هذا الإعلان',
    about: 'عن هذا الإعلان',
    hide: 'إخفاء هذا الإعلان',
    report: 'الإبلاغ عن هذا الإعلان',
    close: 'إغلاق',
    loading: 'جارٍ التحميل…',
    notLoaded: 'لم يُحمَّل النموذج. تحقق من اتصالك وحاول مرة أخرى.',
    from: 'صاحب الإعلان',
    why: 'لماذا يظهر لك',
    whyBody: 'يرى الجميع الإعلانات نفسها، ولا تُختار لأحد بعينه.',
    not: 'ما لا نستخدمه',
    notBody: 'حسابك وسجل مشاهدتك وعمليات بحثك وموقعك الجغرافي.',
    totals: 'لا نحسب إلا المجموع: كم مرة ظهر الإعلان وكم مرة فُتح.',
  },
} as const;

export type AdCardText = { readonly [K in keyof (typeof TEXT)['en']]: string };

export const adCardText = (lang: AdLanguage): AdCardText => TEXT[lang];

export function aboutAd(ad: AdItem, lang: AdLanguage): { title: string; body: string }[] {
  const t = TEXT[lang];
  return [
    { title: t.from, body: ad.sponsor.name },
    { title: t.why, body: t.whyBody },
    { title: t.not, body: `${t.notBody} ${t.totals}` },
  ];
}
