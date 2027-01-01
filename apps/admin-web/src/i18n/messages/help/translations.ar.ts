/** Card and sign help for the Translation management page, Arabic: the same keys as translations.en.ts. */
import type en from './translations.en';
import type { DeepStringRecord } from './types';

const translations: DeepStringRecord<typeof en> = {
  area: {
    title: 'إدارة الترجمات',
    intro: 'نصوص واجهة المنصة بكل لغة، وكيف تعدّلها.',
  },
  items: {
    version: {
      label: 'الإصدار',
      tip: 'إصدار الترجمات المستخدم الآن.',
      body: 'حين يرتفع الإصدار، ترى التطبيقات تغييرًا فتجلب النصوص من جديد.',
    },
    languages: {
      label: 'اللغات',
      tip: 'اللغات التي للمنصة نصوص بها.',
      body: 'لكل نص قيمة بكل لغة من هذه اللغات، وتعدّلها جنبًا إلى جنب في الأسفل.',
    },
    sections: {
      label: 'الأقسام',
      tip: 'عدد الأقسام التي تُجمع فيها النصوص.',
      body: 'اختر قسمًا في الأسفل لترى نصوصه وتعدّلها. وتتبع الأقسام أجزاء المنصة، كالترويسة والمرئيات والقنوات.',
    },
    guidelines: {
      label: 'أقسام الإرشادات',
      tip: 'أقسام صفحة إرشادات المجتمع التي يراها الزوار.',
      body: 'كل مفتاح لقسم واحد، بالعربية والإنجليزية معًا. إيقافه يزيل القسم من الصفحة ويُبقي نصه، وتشغيله يعيده. يغيّرها المشرفون العامّون فقط، ويُسجَّل كل تغيير في سجل التدقيق.',
    },
  },
};

export default translations;
