/**
 * Islamic terms and names in Arabic and English, with common spellings (wiki
 * TOOLS-ADMIN-admin-import-tool, "Shared glossary"). Reviewed data: a pull request changes it.
 * Seeded from terms this repository already shows or matches (video category names and hints,
 * live event types, prayer names, Hijri months, feature docs), so no rendering is new here.
 * Never Quran text: names of surahs and topics only.
 */
import { normalizeSearchText } from './normalize.ts';

export interface GlossaryTerm {
  ar: string;
  /** The preferred English rendering */
  en: string;
  /** Other spellings of either; the counterpart in the other language is always a preferred form */
  variants?: readonly string[];
}

const t = (ar: string, en: string, ...variants: string[]): GlossaryTerm => (variants.length ? { ar, en, variants } : { ar, en });

export const ISLAMIC_GLOSSARY: readonly GlossaryTerm[] = Object.freeze([
  // Quran and its sciences
  t('القرآن', 'Quran', "Qur'an", 'Koran', 'القرآن الكريم'),
  t('تلاوة القرآن', 'Quran recitation'),
  t('تلاوة', 'Recitation', 'Tilawah', 'Tilawa'),
  t('ترتيل', 'Tarteel', 'Tartil'),
  t('تجويد', 'Tajweed', 'Tajwid'),
  t('تفسير', 'Tafsir', 'Tafseer'),
  t('تفسير القرآن', 'Quran tafsir'),
  t('تدبر', 'Tadabbur'),
  t('سورة', 'Surah', 'Sura'),
  t('جزء', 'Juz'),
  t('آية الكرسي', 'Ayat al-Kursi', 'Ayatul Kursi'),
  // Hadith
  t('حديث', 'Hadith', 'Hadeeth', 'الحديث'),
  t('دراسات الحديث', 'Hadith studies'),
  t('إسناد', 'Isnad'),
  // Creed
  t('عقيدة', 'Aqeedah', 'Aqidah', 'Aqeeda', 'العقيدة'),
  t('توحيد', 'Tawheed', 'Tawhid', 'التوحيد'),
  t('إيمان', 'Iman', 'Faith', 'الإيمان'),
  t('شرك', 'Shirk', 'الشرك'),
  // Fiqh
  t('فقه', 'Fiqh', 'Islamic jurisprudence', 'الفقه'),
  t('أصول الفقه', 'Usul al-fiqh', 'Principles of jurisprudence'),
  t('فتوى', 'Fatwa', 'Fatawa', 'فتاوى'),
  t('طهارة', 'Purity', 'Purification', 'Taharah', 'الطهارة'),
  t('زكاة', 'Zakat', 'Zakah', 'الزكاة'),
  t('زكاة الفطر', 'Zakat al-Fitr'),
  t('صيام', 'Fasting', 'Sawm', 'Siyam', 'الصيام', 'صوم', 'الصوم'),
  t('نكاح', 'Marriage', 'Nikah', 'النكاح'),
  // Prayer
  t('صلاة', 'Prayer', 'Salah', 'Salat', 'الصلاة'),
  t('الفجر', 'Fajr'),
  t('صلاة الفجر', 'Fajr prayer'),
  t('الظهر', 'Dhuhr', 'Zuhr'),
  t('صلاة الظهر', 'Dhuhr prayer'),
  t('العصر', 'Asr'),
  t('صلاة العصر', 'Asr prayer'),
  t('المغرب', 'Maghrib'),
  t('صلاة المغرب', 'Maghrib prayer'),
  t('العشاء', 'Isha'),
  t('صلاة العشاء', 'Isha prayer'),
  t('التراويح', 'Taraweeh', 'Tarawih', 'صلاة التراويح'),
  t('صلاة الجمعة', 'Friday prayer', "Jumu'ah", 'Jumuah'),
  t('القبلة', 'Qibla', 'Qiblah'),
  // Sermons, lectures and dawah
  t('خطبة الجمعة', 'Friday sermon', 'Friday khutbah', 'Jumuah khutbah'),
  t('خطبة', 'Khutbah', 'Khutba', 'Sermon'),
  t('خطبة العيد', 'Eid sermon', 'Eid khutbah'),
  t('محاضرات إسلامية', 'Islamic lectures'),
  t('محاضرة', 'Lecture'),
  t('درس', 'Lesson'),
  t('دعوة', 'Dawah', "Da'wah", 'الدعوة'),
  t('نشيد', 'Nasheed', 'Nashid', 'أناشيد', 'أنشودة'),
  // History
  t('سيرة', 'Seerah', 'Sirah', 'Seera', 'السيرة'),
  t('السيرة النبوية', 'Prophetic biography', 'Prophetic seerah'),
  t('قصص الأنبياء', 'Stories of the prophets'),
  t('الصحابة', 'Companions', 'Sahabah', 'Sahaba'),
  t('التاريخ الإسلامي', 'Islamic history'),
  t('الخلافة', 'Caliphate', 'Khilafah'),
  t('ابن تيمية', 'Ibn Taymiyyah', 'Ibn Taymiya', 'Ibn Taymiyah'),
  // Hajj, Ramadan and the year
  t('الحج', 'Hajj', 'حج'),
  t('العمرة', 'Umrah', 'Umra', 'عمرة'),
  t('الحج والعمرة', 'Hajj and Umrah', 'Hajj & Umrah'),
  t('الكعبة', 'Kaaba', "Ka'bah", 'Kabah'),
  t('مكة', 'Makkah', 'Mecca', 'مكة المكرمة'),
  t('المدينة المنورة', 'Madinah', 'Medina'),
  t('ليلة القدر', 'Laylat al-Qadr', 'Laylatul Qadr'),
  t('عيد الفطر', 'Eid al-Fitr', 'Eid ul Fitr'),
  t('سحور', 'Suhoor', 'Suhur', 'السحور'),
  t('إفطار', 'Iftar', 'الإفطار'),
  t('محرم', 'Muharram'),
  t('صفر', 'Safar'),
  t('ربيع الأول', 'Rabi al-Awwal', 'Rabi I'),
  t('ربيع الآخر', 'Rabi al-Thani', 'Rabi II', 'ربيع الثاني'),
  t('جمادى الأولى', 'Jumada al-Awwal', 'Jumada I'),
  t('جمادى الآخرة', 'Jumada al-Thani', 'Jumada II', 'جمادى الثانية'),
  t('رجب', 'Rajab'),
  t('شعبان', 'Shaban', "Sha'ban"),
  t('رمضان', 'Ramadan', 'Ramadhan', 'Ramazan'),
  t('شوال', 'Shawwal'),
  t('ذو القعدة', 'Dhul-Qadah', "Dhu al-Qi'dah"),
  t('ذو الحجة', 'Dhul-Hijjah', 'Dhu al-Hijjah'),
  // Everyday life
  t('أسرة', 'Family', 'الأسرة'),
  t('تربية الأبناء', 'Parenting'),
  t('أخلاق', 'Character', 'Akhlaq', 'الأخلاق'),
  t('أطفال', 'Kids', 'Children'),
]);

const termByForm = new Map<string, GlossaryTerm>();
for (const term of ISLAMIC_GLOSSARY) {
  for (const form of [term.ar, term.en]) termByForm.set(normalizeSearchText(form), term);
}
for (const term of ISLAMIC_GLOSSARY) {
  for (const form of term.variants ?? []) {
    const key = normalizeSearchText(form);
    if (!termByForm.has(key)) termByForm.set(key, term);
  }
}

/** The term a word or phrase names, in either language and any listed spelling. */
export function findGlossaryTerm(text: string): GlossaryTerm | undefined {
  return termByForm.get(normalizeSearchText(text));
}
