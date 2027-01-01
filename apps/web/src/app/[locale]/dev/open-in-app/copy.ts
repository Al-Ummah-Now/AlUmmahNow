import type { Kind } from './links';

interface Copy {
  title: string;
  lead: string;
  notPhone: string;
  kinds: Record<Kind, string>;
  start: string;
  show: string;
  empty: string;
  wrong: string;
  steps: string;
  prepare: string[];
  withApp: string;
  withAppSteps: string[];
  withoutApp: string;
  withoutAppSteps: string[];
  again: string;
  againSteps: string[];
}

/** {host}: the live site's host. {open}, {close}, {missed}, {store}: the bar's own words. */
export const COPY: Record<'en' | 'ar', Copy> = {
  en: {
    title: 'Test “Open in app”',
    lead: 'A test page for Android phones. It is on QA only. The buttons open pages of the live site, {host}, in the app from Google Play.',
    notPhone: 'This browser does not say it is an Android phone, so no bar shows here. The live site would show none either.',
    kinds: { video: 'Video', short: 'Short', live: 'Live', playlist: 'Playlist', post: 'Post', channel: 'Channel' },
    start: 'Start the video at (seconds)',
    show: 'Show the bars',
    empty: 'No link yet.',
    wrong: 'This is not a link of this kind on {host}. Copy it from the browser’s address bar, not from Share.',
    steps: 'What to do',
    prepare: [
      'Open the live site, {host}, and copy the address of one page of each kind from the address bar.',
      'Paste each address in its field below and press “{show}”. A bar shows under each one.',
      'Keep this page’s address: it holds your links, so you can send it to yourself and open it in other apps.',
    ],
    withApp: 'With the app installed',
    withAppSteps: [
      'Press “{open}” in each row. The app opens on that same page, not on its home page.',
      'For the video, type 60 as the start and show the bars again. The app starts the video at one minute.',
      'Go back to the browser. This page is as you left it, without “{missed}”.',
      'Press the cross in a row. That bar goes away. Here it is back when you reload; on the live site it stays away for 90 days.',
    ],
    withoutApp: 'Without the app',
    withoutAppSteps: [
      'Remove the app from the phone, then press “{open}”. The app’s page on Google Play opens.',
      'If nothing opens, “{missed}” shows after about two seconds. Press “{store}” beside it: Google Play opens.',
      'A blank page or an error is a fault. Write down the browser and the row.',
    ],
    again: 'In each browser',
    againSteps: [
      'Do both parts in Chrome, Samsung Internet and Firefox.',
      'Send this page’s address to yourself in WhatsApp, Telegram, Facebook and Instagram, open it there, and do both parts again.',
    ],
  },
  ar: {
    title: 'تجربة «افتح في التطبيق»',
    lead: 'صفحة تجربة لهواتف أندرويد، وهي في بيئة الاختبار فقط. تفتح أزرارها صفحات الموقع الفعلي {host} في التطبيق المثبّت من Google Play.',
    notPhone: 'لا يعرّف هذا المتصفح نفسه بأنه هاتف أندرويد، فلا يظهر الشريط هنا، ولن يظهر في الموقع الفعلي أيضًا.',
    kinds: { video: 'فيديو', short: 'مقطع قصير', live: 'بث مباشر', playlist: 'قائمة تشغيل', post: 'منشور', channel: 'قناة' },
    start: 'ابدأ الفيديو عند (بالثواني)',
    show: 'أظهر الأشرطة',
    empty: 'لا رابط بعد.',
    wrong: 'هذا ليس رابطًا من هذا النوع على {host}. انسخه من شريط العنوان في المتصفح، لا من زر المشاركة.',
    steps: 'ما عليك فعله',
    prepare: [
      'افتح الموقع الفعلي {host}، وانسخ من شريط العنوان عنوان صفحة واحدة من كل نوع.',
      'الصق كل عنوان في حقله أدناه واضغط «{show}». يظهر شريط تحت كل حقل.',
      'احتفظ بعنوان هذه الصفحة، ففيه روابطك، ويمكنك إرساله إلى نفسك وفتحه في تطبيقات أخرى.',
    ],
    withApp: 'والتطبيق مثبّت',
    withAppSteps: [
      'اضغط «{open}» في كل صف. يفتح التطبيق الصفحة نفسها، لا صفحته الرئيسية.',
      'اكتب ٦٠ في وقت بدء الفيديو وأظهر الأشرطة من جديد. يبدأ التطبيق الفيديو عند الدقيقة الأولى.',
      'ارجع إلى المتصفح. تجد هذه الصفحة كما تركتها، من غير «{missed}».',
      'اضغط علامة الإغلاق في أحد الصفوف. يختفي شريطه. يعود هنا عند إعادة تحميل الصفحة، أما في الموقع الفعلي فيبقى مخفيًا ٩٠ يومًا.',
    ],
    withoutApp: 'والتطبيق غير مثبّت',
    withoutAppSteps: [
      'احذف التطبيق من الهاتف ثم اضغط «{open}». تفتح صفحة التطبيق في Google Play.',
      'إن لم يُفتح شيء ظهرت عبارة «{missed}» بعد نحو ثانيتين. اضغط «{store}» بجانبها، فيُفتح Google Play.',
      'الصفحة الفارغة أو رسالة الخطأ خلل. اكتب اسم المتصفح والصف.',
    ],
    again: 'في كل متصفح',
    againSteps: [
      'نفّذ الجزأين في كروم وسامسونج إنترنت وفايرفوكس.',
      'أرسل عنوان هذه الصفحة إلى نفسك في واتساب وتيليجرام وفيسبوك وإنستجرام، وافتحه هناك، ثم أعد الجزأين.',
    ],
  },
};
