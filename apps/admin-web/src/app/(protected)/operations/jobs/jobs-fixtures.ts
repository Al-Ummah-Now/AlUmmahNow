export const pipelines = {
  media: ['Transcoding', 'ترميز المرئيات', 2.84],
  captions: ['Captions & translation', 'التفريغ والترجمة', 1.18],
  shorts: ['Shorts', 'المقاطع القصيرة', 0.63],
  dub: ['Audio tracks', 'المسارات الصوتية', 0.27],
  imports: ['Imports', 'الاستيراد', null],
  publish: ['Publishing', 'النشر', null],
  review: ['Moderation', 'المراجعة', 0.16],
  mail: ['Email', 'البريد الإلكتروني', 0.04],
  duplicates: ['Duplicates', 'المرئيات المكررة', null],
  social: ['Social posting', 'النشر الاجتماعي', 0.12],
  notes: ['Release notes', 'ملاحظات الإصدار', null],
  apps: ['App releases', 'إصدارات التطبيقات', null],
  cost: ['Cost collector', 'جمع بيانات التكلفة', null],
  checks: ['Status checks', 'فحوص الحالة', null],
  admin: ['Admin jobs', 'مهام الإدارة', null],
  events: ['Events & indexing', 'الأحداث والفهرسة', null],
} as const;
export const stateNames = {
  running: ['Running', 'قيد التنفيذ'],
  queued: ['Queued', 'في الطابور'],
  failed: ['Failed', 'فشلت'],
  dlq: ['DLQ', 'طابور الفشل'],
  waiting: ['Waiting', 'بانتظار شرط'],
  succeeded: ['Succeeded', 'نجحت'],
  cancelled: ['Cancelled', 'أُلغيت'],
} as const;
export const channels = [
  ['Open Library', 'المكتبة المفتوحة'],
  ['Horizon', 'الأفق'],
  ['Learning Circle', 'حلقة العلم'],
  ['Platform', 'المنصة'],
] as const;

type Copy = readonly [string, string];
export type Pipeline = keyof typeof pipelines;
export type Status = keyof typeof stateNames;
export type Attempt = { at: number; status: Status; reason: Copy };
export type Job = { id: number; p: Pipeline; c: number; title: Copy; attempts: Attempt[]; progress: number };
export const snapshot = Date.parse('2026-12-13T15:42:12Z');
export const latest = (job: Job) => job.attempts[job.attempts.length - 1];
export const pipelineKeys = Object.keys(pipelines) as Pipeline[];
export const jobs: Job[] = [];
function fixture(
  p: Pipeline,
  s: Status,
  c: number,
  min: number,
  title: Copy,
  reason: Copy,
  count = 1,
  progress = 0,
) {
  const id = jobs.length + 1,
    at = snapshot - min * 60000,
    attempts: Attempt[] = Array.from({ length: count }, (_, i) => ({
      at: at - (count - 1 - i) * 90000,
      status: i === count - 1 ? s : 'failed',
      reason: i === count - 1 ? reason : ['Worker timed out', 'انتهت مهلة المعالجة'],
    }));
  jobs.push({ id, p, c, title, attempts, progress });
}
fixture(
  'captions',
  'failed',
  0,
  0.1,
  ['The night sky', 'السماء ليلًا'],
  ['Transcription timed out', 'انتهت مهلة التفريغ الصوتي'],
  4,
);
fixture(
  'media',
  'running',
  2,
  0.25,
  ['Gardens of Andalusia', 'حدائق الأندلس'],
  ['Encoding HD rendition', 'ترميز النسخة عالية الدقة'],
  1,
  68,
);
fixture(
  'shorts',
  'running',
  1,
  0.5,
  ['A moment of reflection', 'لحظة تأمل'],
  ['Scoring suggested clips', 'تقييم المقاطع المقترحة'],
  2,
  43,
);
fixture(
  'dub',
  'queued',
  0,
  1,
  ['Arabic narration', 'السرد بالعربية'],
  ['Waiting for a worker', 'بانتظار عامل متاح'],
);
fixture(
  'imports',
  'dlq',
  1,
  2,
  ['Archive batch A', 'دفعة الأرشيف أ'],
  ['Source file unavailable', 'ملف المصدر غير متاح'],
  4,
);
fixture(
  'shorts',
  'failed',
  2,
  3,
  ['The first lesson', 'الدرس الأول'],
  ['Clip rendering stopped', 'توقف تصيير المقطع'],
  3,
);
fixture(
  'publish',
  'queued',
  1,
  4,
  ['Weekly gathering', 'اللقاء الأسبوعي'],
  ['Waiting for publisher', 'بانتظار خدمة النشر'],
);
fixture(
  'media',
  'queued',
  0,
  8,
  ['Water & life', 'الماء والحياة'],
  ['At container capacity', 'بلغت الحاويات حد السعة'],
);
fixture(
  'captions',
  'waiting',
  1,
  12,
  ['Reading together', 'نقرأ معًا'],
  ['Waiting for budget reset', 'بانتظار تجدد الميزانية'],
);
fixture(
  'media',
  'running',
  0,
  13,
  ['Paths of knowledge', 'دروب المعرفة'],
  ['Packaging audio', 'تجهيز حزمة الصوت'],
  1,
  83,
);
fixture(
  'imports',
  'running',
  1,
  18,
  ['Archive batch B', 'دفعة الأرشيف ب'],
  ['Attaching subtitles', 'إرفاق الترجمة'],
  1,
  57,
);
fixture(
  'captions',
  'running',
  2,
  32,
  ['The morning walk', 'جولة الصباح'],
  ['Translating to Arabic', 'الترجمة إلى العربية'],
  1,
  32,
);
fixture('shorts', 'queued', 2, 2, ['The olive tree', 'شجرة الزيتون'], ['Waiting to render', 'بانتظار التصيير']);
for (const [i, p] of pipelineKeys.slice(6).entries())
  fixture(p, 'succeeded', 3, 75 + i * 20, [pipelines[p][0], pipelines[p][1]], ['Completed', 'اكتملت المهمة']);
