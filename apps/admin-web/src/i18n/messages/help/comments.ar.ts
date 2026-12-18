/** Card and sign help for Comments, Arabic: the same keys as comments.en.ts. */
import type en from './comments.en';
import type { DeepStringRecord } from './types';

const comments: DeepStringRecord<typeof en> = {
  area: {
    title: 'التعليقات',
    intro: 'التعليقات على المرئيات في المنصة كلها: ما تعنيه الوسوم على كل تعليق.',
  },
  items: {
    reply: {
      label: 'رد',
      tip: 'هذا التعليق ردٌّ على تعليق آخر، لا على المرئي نفسه.',
      body: 'الردود مستوى واحد فقط: الرد ينتمي دائمًا إلى تعليق رئيسي على المرئي نفسه.',
    },
    hidden: {
      label: 'مخفي',
      tip: 'أخفى مشرفٌ هذا التعليق، فلم يعد المشاهدون يرونه.',
      body: 'يبقى التعليق المخفي محفوظًا ليمكن مراجعة القرار، لكنه لا يظهر تحت المرئي. والإخفاء غالبًا نتيجة بلاغ أو قرار في دردشة بث مباشر.',
    },
  },
};

export default comments;
