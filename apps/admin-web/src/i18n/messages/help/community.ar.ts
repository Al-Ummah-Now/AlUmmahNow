/** Card and sign help for Community posts, Arabic: the same keys as community.en.ts. */
import type en from './community.en';
import type { DeepStringRecord } from './types';

const community: DeepStringRecord<typeof en> = {
  area: {
    title: 'منشورات المجتمع',
    intro: 'المنشورات التي تشاركها القنوات في لسان المجتمع: ما تعنيه الوسوم على كل منشور.',
  },
  items: {
    'post-type': {
      label: 'نوع المنشور',
      tip: 'نوع هذا المنشور: نص، أو صورة، أو استطلاع، أو اختبار، أو مرئي، أو رابط، وغير ذلك.',
      body: 'يذكر النوع ما يحمله المنشور إلى جانب نصّه. للاستطلاع والاختبار خيارات يجيب عنها الناس، ولمنشور الصورة أو الصورة المتحركة أو البطاقات صور، ومنشور المرئي أو الرابط يشير إلى أحدهما. وتُحسب الإعجابات والتعليقات بالطريقة نفسها لكل الأنواع.',
    },
  },
};

export default community;
