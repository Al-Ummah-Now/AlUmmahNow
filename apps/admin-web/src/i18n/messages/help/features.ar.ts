/** Card and sign help for Features, Arabic: the same keys as features.en.ts. */
import type en from './features.en';
import type { DeepStringRecord } from './types';

const features: DeepStringRecord<typeof en> = {
  area: {
    title: 'الميزات',
    intro: 'المفاتيح التي تشغّل أجزاء من موقع المرئيات وتوقفها، مع سجل كل تغيير.',
  },
  items: {
    undo: {
      label: 'تراجع',
      tip: 'أُجري هذا التغيير بزر «تراجع»، فأعاد المفتاح إلى ما كان عليه.',
      body: 'أما بقية التغييرات فأُجريت من صفحة الميزات. ويذكر كل سطر من أجراه.',
    },
  },
};

export default features;
