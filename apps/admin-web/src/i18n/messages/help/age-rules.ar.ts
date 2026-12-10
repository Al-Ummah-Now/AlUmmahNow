/** Card and sign help for Age rules, Arabic: the same keys as age-rules.en.ts. */
import type en from './age-rules.en';
import type { DeepStringRecord } from './types';

const ageRules: DeepStringRecord<typeof en> = {
  area: {
    title: 'قواعد العمر',
    intro: 'العمر المطلوب في الحساب لكل أمر. وتسري القواعد ما دام مفتاح «قواعد العمر» في الميزات مشغّلًا.',
  },
  items: {
    checks: {
      label: 'قبل تشغيل المفتاح',
      tip: 'ما يجب أن يكون جاهزًا قبل تشغيل قواعد العمر: تاريخ الميلاد في الحسابات، والأعمار في هذه الصفحة، وأحداث الحسابات.',
      body: 'يذكر كل سطر هل هو جاهز أم لا. ويذكر السطر الأعلى هل المفتاح مشغّل، أو جاهز للتشغيل، أو غير جاهز بعد.',
    },
    ages: {
      label: 'الأعمار',
      tip: 'أدنى عمر للحساب، ولكل أمر يحتاج إلى عمر أعلى.',
      body: 'لا نعرف إلا الفئة العمرية التي ينتمي إليها الحساب، لا العمر الدقيق. وحفظ أي تغيير ينشئ نسخة جديدة من القواعد.',
    },
  },
};

export default ageRules;
