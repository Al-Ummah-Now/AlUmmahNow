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
import { fillTemplate, formatDurationWords, formatNumber, formatTime, isArabicLocale, pluralCategory, type FormatLocale } from './locale-format';

export const PRAYER_NAMES = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'] as const;
export type PrayerName = (typeof PRAYER_NAMES)[number];
/** The five prayers (sunrise is a time, not a prayer: no reminder, no pause) */
export const FIVE_PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'] as const satisfies readonly PrayerName[];
export type FivePrayer = (typeof FIVE_PRAYERS)[number];

/** Calculation methods (AlAdhan's numbers, 6 is unused there); the angles are in docs/islamic-features/CONTRACT.md */
export const PRAYER_METHOD_IDS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23] as const;
export type PrayerMethodId = (typeof PRAYER_METHOD_IDS)[number];
/** `auto` is the usual method in the city's country */
export type PrayerMethod = 'auto' | PrayerMethodId;
/** The order of the settings list: the widely used ones first, then by region */
export const PRAYER_METHOD_CHOICES: readonly PrayerMethod[] = ['auto', 3, 4, 5, 1, 2, 15, 16, 8, 9, 10, 23, 13, 17, 20, 11, 21, 19, 18, 12, 22, 14, 7, 0];
export type AsrMethod = 'standard' | 'hanafi';
export const HIJRI_SHIFTS = [-2, -1, 0, 1, 2] as const;
export type HijriShift = (typeof HIJRI_SHIFTS)[number];

export interface HijriParts {
  day: number;
  /** 1–12 */
  month: number;
  year: number;
}

/**
 * The synced choices (GET/PUT /api/profile/islamic). Reminders and pausing at prayer time are per
 * device and never sent.
 */
export interface IslamicAccountPrefs {
  /** The master switch: off hides every Islamic feature */
  enabled: boolean;
  /** A catalogue id (GeoNames), never coordinates */
  cityId: string | null;
  calculationMethod: PrayerMethod;
  asrMethod: AsrMethod;
  qiblaEnabled: boolean;
  hijriEnabled: boolean;
  hijriShiftDays: HijriShift;
  ramadanMode: boolean;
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
    /** The same button before a city is chosen */
    chooseCity: string;
    useLocation: string;
    /** Under Use my location (E21-D3) */
    locationNote: string;
    /** The browser refused the location or could not find it */
    locationFailed: string;
    searchCity: string;
    noCity: string;
    citiesFailed: string;
    /** Under the city search: the licence asks for it. "Cities from {source}" */
    citiesCredit: string;
    /** The account did not take a change; it was put back */
    saveFailed: string;
    method: string;
    /** "Automatic — {method}" */
    methodAuto: string;
    /** While no city is chosen */
    methodAutoShort: string;
    methodDescription: string;
    asr: string;
    asrStandard: string;
    asrHanafi: string;
    asrDescription: string;
    reminders: string;
    remindersDescription: string;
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
    /** Device-only note for pausing */
    deviceNote: string;
  };
  prayers: Record<PrayerName, string>;
  methods: Record<PrayerMethodId, string>;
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
    /** "Times by {provider}": only when an outside service gave the times (credits.provider) */
    credit: string;
    provider: string;
    /** The calculation method's name, above the credit (UNIFY §6) */
    methodLine: string;
    /** The times are a calculation, not an announcement */
    calculatedNote: string;
    unavailable: string;
    qiblaTitle: string;
    /** "{degrees}° from true north" */
    qiblaBearing: string;
    qiblaHow: string;
    showCompass: string;
    settingsLink: string;
  };
  compass: {
    close: string;
    /** The letters on the dial, clockwise from north */
    letters: readonly [string, string, string, string];
    /** "Turn right {degrees}"; {degrees} is a counted phrase ("40 degrees") */
    turnRight: string;
    turnLeft: string;
    facing: string;
    facingNote: string;
    /** "Your phone points to {degrees}" */
    heading: string;
    hint: string;
    starting: string;
    /** Low accuracy: describes the movement. Never «٨»: the Arabic-Indic eight is a caret, not two loops */
    calibrate: string;
    calibrateNote: string;
    /** No sensor answered */
    none: string;
    /** The viewer or the browser refused motion access */
    blocked: string;
    /** By hand: "Face north, then turn right {degrees}." */
    manual: string;
    manualNorth: string;
  };
  reminder: {
    /** "{prayer} in {duration}" */
    title: string;
    /** "{time}, {city}" */
    body: string;
    dismiss: string;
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
    /** The live line in the last hour before Maghrib: "Iftar in 25 min" */
    iftarIn: string;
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
    chooseCity: 'Choose a city',
    useLocation: 'Use my location',
    locationNote: 'Your location stays on this device. We only save the city.',
    locationFailed: 'We couldn’t find your location. Search for your city instead.',
    searchCity: 'Search for a city',
    noCity: 'No city found. Try a larger city nearby.',
    citiesFailed: 'The city list can’t be loaded right now. Try again later.',
    citiesCredit: 'Cities from {source}',
    saveFailed: 'That change wasn’t saved. Try again.',
    method: 'Calculation method',
    methodAuto: 'Automatic — {method}',
    methodAutoShort: 'Automatic',
    methodDescription: 'Automatic uses the usual method in your city’s country.',
    asr: 'Asr',
    asrStandard: 'Standard',
    asrHanafi: 'Hanafi',
    asrDescription: "Standard: Shafi'i, Maliki and Hanbali",
    reminders: 'Prayer reminders',
    remindersDescription: 'A note on screen 10 minutes before each prayer you choose, while Al Ummah Now is open.',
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
    0: 'Shia Ithna-Ashari, Leva Institute, Qum',
    1: 'University of Islamic Sciences, Karachi',
    2: 'Islamic Society of North America',
    3: 'Muslim World League',
    4: 'Umm al-Qura, Makkah',
    5: 'Egyptian General Authority',
    7: 'Institute of Geophysics, Tehran',
    8: 'Gulf Region',
    9: 'Kuwait',
    10: 'Qatar',
    11: 'Majlis Ugama Islam Singapura',
    12: 'Union of Islamic Organisations of France',
    13: 'Diyanet, Türkiye',
    14: 'Spiritual Administration of Muslims of Russia',
    15: 'Moonsighting Committee Worldwide',
    16: 'Dubai',
    17: 'JAKIM, Malaysia',
    18: 'Tunisia',
    19: 'Algeria',
    20: 'Ministry of Religious Affairs, Indonesia',
    21: 'Morocco',
    22: 'Islamic Community of Lisbon',
    23: 'Ministry of Awqaf, Jordan',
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
    settingsLink: 'Settings',
  },
  compass: {
    close: 'Close compass',
    letters: ['N', 'E', 'S', 'W'],
    turnRight: 'Turn right {degrees}',
    turnLeft: 'Turn left {degrees}',
    facing: 'You’re facing the Qibla',
    facingNote: 'The Kaaba is straight ahead.',
    heading: 'Your phone points to {degrees}',
    hint: 'Hold your phone flat, away from metal and magnets.',
    starting: 'Starting the compass…',
    calibrate: 'Move your phone in a figure eight',
    calibrateNote: 'The compass isn’t accurate yet. Keep going until it comes back.',
    none: 'This phone has no compass',
    blocked: 'The browser didn’t allow the compass',
    manual: 'Face north, then turn right {degrees}.',
    manualNorth: 'A map app can show you where north is.',
  },
  reminder: {
    title: '{prayer} in {duration}',
    body: '{time}, {city}',
    dismiss: 'Dismiss reminder',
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
    iftarIn: 'Iftar in {duration}',
  },
};

const AR: IslamicTranslations = {
  settings: {
    title: 'الميزات الإسلامية',
    description: 'مواقيت الصلاة والقبلة والتاريخ الهجري',
    offNote: 'متوقفة: لا يظهر شيء من مواقيت الصلاة أو القبلة أو التاريخ الهجري.',
    city: 'المدينة',
    cityNone: 'لم تُختر مدينة',
    change: 'تغيير',
    chooseCity: 'اختر مدينة',
    useLocation: 'استخدم موقعي',
    locationNote: 'يبقى موقعك على هذا الجهاز. لا نحفظ إلا المدينة.',
    locationFailed: 'تعذّر تحديد موقعك. ابحث عن مدينتك بدلًا من ذلك.',
    searchCity: 'ابحث عن مدينة',
    noCity: 'لا توجد مدينة بهذا الاسم. جرّب مدينة أكبر قريبة منك.',
    citiesFailed: 'تعذّر تحميل قائمة المدن الآن. حاول لاحقًا.',
    citiesCredit: 'المدن من {source}',
    saveFailed: 'لم يُحفظ هذا التغيير. حاول مرة أخرى.',
    method: 'طريقة الحساب',
    methodAuto: 'تلقائي: {method}',
    methodAutoShort: 'تلقائي',
    methodDescription: 'التلقائي يستخدم الطريقة المعتادة في بلد مدينتك.',
    asr: 'العصر',
    asrStandard: 'الجمهور',
    asrHanafi: 'الحنفي',
    asrDescription: 'الجمهور: الشافعي والمالكي والحنبلي',
    reminders: 'تذكير بالصلاة',
    remindersDescription: 'تذكير على الشاشة قبل كل صلاة تختارها بعشر دقائق، ما دامت الأمة الآن مفتوحة.',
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
    0: 'الشيعة الإمامية، معهد ليفا، قم',
    1: 'جامعة العلوم الإسلامية، كراتشي',
    2: 'الجمعية الإسلامية لأمريكا الشمالية',
    3: 'رابطة العالم الإسلامي',
    4: 'أم القرى، مكة المكرمة',
    5: 'الهيئة المصرية العامة للمساحة',
    7: 'معهد الجيوفيزياء، طهران',
    8: 'منطقة الخليج',
    9: 'الكويت',
    10: 'قطر',
    11: 'المجلس الإسلامي في سنغافورة',
    12: 'اتحاد المنظمات الإسلامية في فرنسا',
    13: 'رئاسة الشؤون الدينية التركية',
    14: 'الإدارة الدينية لمسلمي روسيا',
    15: 'لجنة رؤية الهلال العالمية',
    16: 'دبي',
    17: 'إدارة التنمية الإسلامية الماليزية',
    18: 'تونس',
    19: 'الجزائر',
    20: 'وزارة الشؤون الدينية الإندونيسية',
    21: 'المغرب',
    22: 'الجماعة الإسلامية في لشبونة',
    23: 'وزارة الأوقاف الأردنية',
  },
  hijriMonths: ['محرم', 'صفر', 'ربيع الأول', 'ربيع الآخر', 'جمادى الأولى', 'جمادى الآخرة', 'رجب', 'شعبان', 'رمضان', 'شوال', 'ذو القعدة', 'ذو الحجة'],
  hijriDate: '{date} هـ',
  strip: {
    next: '{prayer} {time}',
    line: '{next}، {until}، {city}',
    inDuration: 'بعد {duration}',
    now: 'الآن',
    open: 'مواقيت الصلاة',
    label: 'الصلاة التالية',
  },
  card: {
    title: 'مواقيت الصلاة',
    today: 'اليوم',
    next: 'التالية',
    credit: 'المواقيت من {provider}',
    provider: 'موقع الأذان',
    methodLine: '{method}',
    calculatedNote: 'أوقات محسوبة، وليست إعلانًا من مسجد.',
    unavailable: 'تعذّر تحميل مواقيت الصلاة الآن. حاول لاحقًا.',
    qiblaTitle: 'القبلة',
    qiblaBearing: '{degrees} درجة من الشمال الحقيقي',
    qiblaHow: 'استدر من الشمال باتجاه عقارب الساعة بهذه الزاوية لتستقبل الكعبة من مدينتك.',
    showCompass: 'إظهار البوصلة',
    settingsLink: 'الإعدادات',
  },
  compass: {
    close: 'إغلاق البوصلة',
    letters: ['ش', 'ق', 'ج', 'غ'],
    turnRight: 'استدر يمينًا {degrees}',
    turnLeft: 'استدر يسارًا {degrees}',
    facing: 'أنت الآن باتجاه القبلة',
    facingNote: 'الكعبة أمامك مباشرة.',
    heading: 'هاتفك يتجه إلى {degrees}',
    hint: 'أمسك هاتفك مستويًا، بعيدًا عن المعادن والمغناطيس.',
    starting: 'يجري تشغيل البوصلة…',
    calibrate: 'حرّك هاتفك في حلقتين متصلتين كما في الرسم',
    calibrateNote: 'البوصلة غير دقيقة بعد. واصل الحركة حتى تعود.',
    none: 'لا توجد بوصلة في هذا الهاتف',
    blocked: 'لم يسمح المتصفح باستخدام البوصلة',
    manual: 'قف باتجاه الشمال، ثم استدر يمينًا {degrees}.',
    manualNorth: 'يمكن لتطبيق خرائط أن يريك اتجاه الشمال.',
  },
  reminder: {
    title: '{prayer} بعد {duration}',
    body: '{time}، {city}',
    dismiss: 'إغلاق التذكير',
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
    iftarIn: 'الإفطار بعد {duration}',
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
 * The Hijri date from the API's numeric parts:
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

const AR_DEGREES: Partial<Record<Intl.LDMLPluralRule, string>> = { few: 'درجات', many: 'درجة' };

/** Counted degrees in words: "40 degrees", «٤٠ درجة», «٥ درجات», «درجتين» (never a degree sign in Arabic) */
export function formatDegrees(locale: FormatLocale, degrees: number): string {
  const n = Math.round(degrees);
  if (isArabicLocale(locale)) {
    if (n === 1) return 'درجة واحدة';
    if (n === 2) return 'درجتين';
    return `${plain(locale, n)} ${AR_DEGREES[pluralCategory(locale, n)] ?? 'درجة'}`;
  }
  return `${plain(locale, n)} ${n === 1 ? 'degree' : 'degrees'}`;
}

export interface PrayerReminderInput {
  prayer: FivePrayer;
  /** The prayer's time, epoch ms */
  at: number;
  now: number;
  timeZone: string;
  /** The city's name in the viewer's language */
  city: string;
}

/**
 * The prayer reminder a person receives, the same words in every app: "Maghrib in 10 minutes" / "5:01 PM, Cairo"; «المغرب بعد ١٠ دقائق» / «٥:٠١ م، القاهرة».
 */
export function formatPrayerReminder(locale: FormatLocale, { prayer, at, now, timeZone, city }: PrayerReminderInput): { title: string; body: string } {
  const t = islamicTranslations(locale);
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  return {
    title: fillTemplate(locale, t.reminder.title, { prayer: t.prayers[prayer], duration: formatDurationWords(locale, minutes * 60, { unitDisplay: 'long' }) }),
    body: fillTemplate(locale, t.reminder.body, { time: formatTime(locale, at, { hour: 'numeric', minute: '2-digit', timeZone }), city }),
  };
}
