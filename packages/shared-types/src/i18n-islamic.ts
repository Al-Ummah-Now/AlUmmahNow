/**
 * Islamic features (wiki E21 §3, §4 21.1 and 21.2), en/ar: the viewer's own switch for prayer
 * times, Qibla and the Hijri date, and the surfaces they add (Home strip, prayer card, the player's
 * "Time for salah" card, the secondary Hijri date, the Ramadan rail).
 *
 * Owner (2026-12-20): these features are optional for every viewer, off until the viewer turns the
 * master switch on in Settings. Credits are never part of this section.
 *
 * Tone (wiki "Copy Tone Guide"): plain, no preaching, no streaks or badges. Arabic says «مرئيات»,
 * never «فيديو», uses «،» and has no Latin letters or ASCII digits outside placeholders. Every
 * number, time and date goes through locale-format (٠–٩ in Arabic, never grouped).
 */
import { fillTemplate, formatNumber, isArabicLocale, type FormatLocale } from './locale-format';

export const PRAYER_NAMES = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'] as const;
export type PrayerName = (typeof PRAYER_NAMES)[number];
/** The five prayers (sunrise is a time, not a prayer: no reminder, no pause) */
export const FIVE_PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'] as const satisfies readonly PrayerName[];
export type FivePrayer = (typeof FIVE_PRAYERS)[number];

/** Calculation methods offered to viewers (AlAdhan ids); `auto` resolves to the city's country default */
export const PRAYER_METHODS = ['auto', 'egypt', 'mwl', 'isna', 'umm-al-qura', 'karachi', 'dubai', 'kuwait', 'qatar', 'singapore', 'turkey'] as const;
export type PrayerMethod = (typeof PRAYER_METHODS)[number];
export type AsrMethod = 'standard' | 'hanafi';
export const HIJRI_SHIFTS = [-2, -1, 0, 1, 2] as const;
export type HijriShift = (typeof HIJRI_SHIFTS)[number];

export interface HijriParts {
  day: number;
  /** 1–12 */
  month: number;
  year: number;
}

export interface IslamicTranslations {
  settings: {
    /** Section and master switch title */
    title: string;
    /** Under the master switch */
    description: string;
    /** Shown while the switch is off */
    offNote: string;
    city: string;
    cityNone: string;
    change: string;
    useLocation: string;
    /** Under Use my location (E21-D3) */
    locationNote: string;
    searchCity: string;
    method: string;
    /** "Automatic — {method}" */
    methodAuto: string;
    methodDescription: string;
    asr: string;
    asrStandard: string;
    asrHanafi: string;
    asrDescription: string;
    reminders: string;
    remindersDescription: string;
    /** Browser notifications are needed: a button asks */
    remindersPermission: string;
    /** Shown instead of the button when the browser blocks notifications for the site */
    remindersBlocked: string;
    pause: string;
    pauseDescription: string;
    qibla: string;
    qiblaDescription: string;
    hijri: string;
    hijriDescription: string;
    hijriShift: string;
    hijriShiftDescription: string;
    /** "{n} days" with sign, for the shift choices */
    hijriShiftNone: string;
    ramadan: string;
    ramadanDescription: string;
    /** Device-only note for reminders and pause */
    deviceNote: string;
  };
  prayers: Record<PrayerName, string>;
  methods: Record<Exclude<PrayerMethod, 'auto'>, string>;
  /** Hijri month names, 1–12 */
  hijriMonths: readonly string[];
  /** "{date} AH" */
  hijriDate: string;
  strip: {
    /** "{prayer} {time}" */
    next: string;
    /** The whole line: "Asr 2:47 PM · in 47 min · Cairo"; Arabic uses «،» (UNIFY §7, §10) */
    line: string;
    /** "in {duration}" */
    inDuration: string;
    /** "now" while the prayer's time has just begun */
    now: string;
    open: string;
    label: string;
  };
  card: {
    title: string;
    today: string;
    /** "Next: {prayer}" badge */
    next: string;
    /** "Times by {provider}" */
    credit: string;
    provider: string;
    /** The calculation method's name, above the credit (UNIFY §6) */
    methodLine: string;
    /** The provider's answer is a calculation, not an announcement */
    calculatedNote: string;
    unavailable: string;
    qiblaTitle: string;
    /** "{degrees}° from true north" */
    qiblaBearing: string;
    qiblaHow: string;
    showCompass: string;
    compassUnavailable: string;
    settingsLink: string;
  };
  salah: {
    /** "Time for {prayer}" */
    title: string;
    /** Primary: stays paused, the place is kept, the card closes and the player shows Resume */
    resumeLater: string;
    /** Secondary: the card closes and playback continues at once */
    keepWatching: string;
    /** The player's button after Resume later */
    resume: string;
  };
  ramadan: {
    title: string;
    /** "Iftar {time} · Suhoor ends {time}"; Arabic uses «،» (UNIFY §9) */
    markers: string;
    iftar: string;
    suhoor: string;
  };
}

const EN: IslamicTranslations = {
  settings: {
    title: 'Islamic features',
    description: 'Prayer times, Qibla and the Hijri date',
    offNote: 'Off: nothing about prayer times, Qibla or the Hijri date shows anywhere.',
    city: 'City',
    cityNone: 'No city chosen',
    change: 'Change',
    useLocation: 'Use my location',
    locationNote: 'Your location stays on this device. We only save the city.',
    searchCity: 'Search for a city',
    method: 'Calculation method',
    methodAuto: 'Automatic — {method}',
    methodDescription: 'Automatic uses the usual method in your city’s country.',
    asr: 'Asr',
    asrStandard: 'Standard',
    asrHanafi: 'Hanafi',
    asrDescription: "Standard: Shafi'i, Maliki and Hanbali",
    reminders: 'Prayer reminders',
    remindersDescription: 'A notification 10 minutes before each prayer you choose.',
    remindersPermission: 'Allow notifications',
    remindersBlocked: 'Notifications are blocked for this site. Allow them in your browser’s site settings.',
    pause: 'Pause videos at prayer time',
    pauseDescription: 'Pauses once when a prayer time begins. It never resumes by itself.',
    qibla: 'Qibla',
    qiblaDescription: 'The direction of the Kaaba from your city.',
    hijri: 'Hijri date',
    hijriDescription: 'Shows the Hijri date next to full dates.',
    hijriShift: 'Adjust Hijri date',
    hijriShiftDescription: 'Move it a day or two to match your local moon sighting.',
    hijriShiftNone: 'No change',
    ramadan: 'Ramadan mode',
    ramadanDescription: 'Shows during Ramadan: suhoor and iftar times and a Ramadan row on Home.',
    deviceNote: 'Reminders and pausing apply on this device only.',
  },
  prayers: { fajr: 'Fajr', sunrise: 'Sunrise', dhuhr: 'Dhuhr', asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha' },
  methods: {
    egypt: 'Egyptian General Authority',
    mwl: 'Muslim World League',
    isna: 'Islamic Society of North America',
    'umm-al-qura': 'Umm al-Qura, Makkah',
    karachi: 'University of Islamic Sciences, Karachi',
    dubai: 'Dubai',
    kuwait: 'Kuwait',
    qatar: 'Qatar',
    singapore: 'Majlis Ugama Islam Singapura',
    turkey: 'Diyanet, Türkiye',
  },
  hijriMonths: ['Muharram', 'Safar', 'Rabi I', 'Rabi II', 'Jumada I', 'Jumada II', 'Rajab', 'Shaban', 'Ramadan', 'Shawwal', 'Dhul-Qadah', 'Dhul-Hijjah'],
  hijriDate: '{date} AH',
  strip: {
    next: '{prayer} {time}',
    line: '{next} · {until} · {city}',
    inDuration: 'in {duration}',
    now: 'now',
    open: 'Prayer times',
    label: 'Next prayer',
  },
  card: {
    title: 'Prayer times',
    today: 'Today',
    next: 'Next',
    credit: 'Times by {provider}',
    provider: 'AlAdhan',
    methodLine: '{method}',
    calculatedNote: 'Calculated times, not a mosque announcement.',
    unavailable: 'Prayer times can’t be loaded right now. Try again later.',
    qiblaTitle: 'Qibla',
    qiblaBearing: '{degrees}° from true north',
    qiblaHow: 'Turn clockwise from north by this angle to face the Kaaba from your city.',
    showCompass: 'Show compass',
    compassUnavailable: 'This device has no compass we can use.',
    settingsLink: 'Settings',
  },
  salah: {
    title: 'Time for {prayer}',
    resumeLater: 'Resume later',
    keepWatching: 'Keep watching',
    resume: 'Resume',
  },
  ramadan: {
    title: 'Ramadan',
    markers: '{iftar} · {suhoor}',
    iftar: 'Iftar {time}',
    suhoor: 'Suhoor ends {time}',
  },
};

const AR: IslamicTranslations = {
  settings: {
    title: 'الميزات الإسلامية',
    description: 'مواقيت الصلاة والقبلة والتاريخ الهجري',
    offNote: 'متوقفة: لا يظهر شيء من أوقات الصلاة أو القبلة أو التاريخ الهجري.',
    city: 'المدينة',
    cityNone: 'لم تُختر مدينة',
    change: 'تغيير',
    useLocation: 'استخدم موقعي',
    locationNote: 'يبقى موقعك على هذا الجهاز. لا نحفظ إلا المدينة.',
    searchCity: 'ابحث عن مدينة',
    method: 'طريقة الحساب',
    methodAuto: 'تلقائي: {method}',
    methodDescription: 'التلقائي يستخدم الطريقة المعتادة في بلد مدينتك.',
    asr: 'العصر',
    asrStandard: 'الجمهور',
    asrHanafi: 'الحنفي',
    asrDescription: 'الجمهور: الشافعي والمالكي والحنبلي',
    reminders: 'تذكير بالصلاة',
    remindersDescription: 'تنبيه قبل كل صلاة تختارها بعشر دقائق.',
    remindersPermission: 'السماح بالتنبيهات',
    remindersBlocked: 'التنبيهات محظورة لهذا الموقع. اسمح بها من إعدادات الموقع في متصفحك.',
    pause: 'إيقاف المرئيات مؤقتًا عند وقت الصلاة',
    pauseDescription: 'يوقف التشغيل مرة واحدة عند دخول الوقت، ولا يستأنف وحده.',
    qibla: 'القبلة',
    qiblaDescription: 'اتجاه الكعبة من مدينتك.',
    hijri: 'التاريخ الهجري',
    hijriDescription: 'يعرض التاريخ الهجري بجانب التواريخ الكاملة.',
    hijriShift: 'تعديل التاريخ الهجري',
    hijriShiftDescription: 'قدّمه أو أخّره يومًا أو يومين ليوافق رؤية الهلال عندك.',
    hijriShiftNone: 'بلا تعديل',
    ramadan: 'وضع رمضان',
    ramadanDescription: 'يظهر في رمضان فقط: وقتا السحور والإفطار وصف رمضان.',
    deviceNote: 'التذكير والإيقاف يعملان على هذا الجهاز فقط.',
  },
  prayers: { fajr: 'الفجر', sunrise: 'الشروق', dhuhr: 'الظهر', asr: 'العصر', maghrib: 'المغرب', isha: 'العشاء' },
  methods: {
    egypt: 'الهيئة المصرية العامة للمساحة',
    mwl: 'رابطة العالم الإسلامي',
    isna: 'الجمعية الإسلامية لأمريكا الشمالية',
    'umm-al-qura': 'أم القرى، مكة المكرمة',
    karachi: 'جامعة العلوم الإسلامية، كراتشي',
    dubai: 'دبي',
    kuwait: 'الكويت',
    qatar: 'قطر',
    singapore: 'المجلس الإسلامي في سنغافورة',
    turkey: 'رئاسة الشؤون الدينية التركية',
  },
  hijriMonths: ['محرم', 'صفر', 'ربيع الأول', 'ربيع الآخر', 'جمادى الأولى', 'جمادى الآخرة', 'رجب', 'شعبان', 'رمضان', 'شوال', 'ذو القعدة', 'ذو الحجة'],
  hijriDate: '{date} هـ',
  strip: {
    next: '{prayer} {time}',
    line: '{next}، {until}، {city}',
    inDuration: 'بعد {duration}',
    now: 'الآن',
    open: 'أوقات الصلاة',
    label: 'الصلاة القادمة',
  },
  card: {
    title: 'أوقات الصلاة',
    today: 'اليوم',
    next: 'القادمة',
    credit: 'المواقيت من {provider}',
    provider: 'موقع الأذان',
    methodLine: '{method}',
    calculatedNote: 'أوقات محسوبة، وليست إعلانًا من مسجد.',
    unavailable: 'تعذّر تحميل أوقات الصلاة الآن. حاول لاحقًا.',
    qiblaTitle: 'القبلة',
    qiblaBearing: '{degrees} درجة من الشمال الحقيقي',
    qiblaHow: 'استدر من الشمال باتجاه عقارب الساعة بهذه الزاوية لتستقبل الكعبة من مدينتك.',
    showCompass: 'إظهار البوصلة',
    compassUnavailable: 'لا توجد في هذا الجهاز بوصلة يمكن استخدامها.',
    settingsLink: 'الإعدادات',
  },
  salah: {
    title: 'حان وقت {prayer}',
    resumeLater: 'أكمل لاحقًا',
    keepWatching: 'متابعة المشاهدة',
    resume: 'استئناف',
  },
  ramadan: {
    title: 'رمضان',
    markers: '{iftar}، {suhoor}',
    iftar: 'الإفطار {time}',
    suhoor: 'ينتهي السحور {time}',
  },
};

export function islamicTranslations(locale: FormatLocale): IslamicTranslations {
  return isArabicLocale(locale) ? AR : EN;
}

/** A whole number with no grouping in either language (years: "1448", «١٤٤٨») */
function plain(locale: FormatLocale, value: number): string {
  return formatNumber(locale, value, { useGrouping: false, maximumFractionDigits: 0 });
}

/**
 * The Hijri date from the provider's numeric parts (E21-D2: never the provider's text):
 * "3 Rajab 1448 AH", «٣ رجب ١٤٤٨ هـ».
 */
export function formatHijriDate(locale: FormatLocale, parts: HijriParts): string {
  const t = islamicTranslations(locale);
  const month = t.hijriMonths[parts.month - 1] ?? '';
  return fillTemplate(locale, t.hijriDate, { date: `${plain(locale, parts.day)} ${month} ${plain(locale, parts.year)}` });
}

/** The Qibla bearing, whole degrees: "136° from true north", «١٣٦ درجة من الشمال الحقيقي» (a degree sign beside Arabic digits reads as «٥») */
export function formatQiblaBearing(locale: FormatLocale, degrees: number): string {
  return fillTemplate(locale, islamicTranslations(locale).card.qiblaBearing, { degrees: plain(locale, Math.round(degrees) % 360) });
}

/** A Hijri shift choice: "No change", "+1 day", "−2 days" / «بلا تعديل»، «زائد يوم»، «ناقص يومين» */
export function formatHijriShift(locale: FormatLocale, shift: number): string {
  if (shift === 0) return islamicTranslations(locale).settings.hijriShiftNone;
  const n = Math.abs(shift);
  if (isArabicLocale(locale)) return `${shift > 0 ? 'زائد' : 'ناقص'} ${n === 1 ? 'يوم' : 'يومين'}`;
  return `${shift > 0 ? '+' : '−'}${n} ${n === 1 ? 'day' : 'days'}`;
}
