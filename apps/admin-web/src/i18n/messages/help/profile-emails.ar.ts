/** Card and sign help for Profile emails, Arabic: the same keys as profile-emails.en.ts. */
import type en from './profile-emails.en';
import type { DeepStringRecord } from './types';

const profileEmails: DeepStringRecord<typeof en> = {
  area: {
    title: 'بريد الملفات الشخصية',
    intro: 'يقارن البريد المحفوظ في الملفات الشخصية وقنواتها بحسابات تسجيل الدخول. ولا يفتحه إلا المشرفون العامّون.',
  },
  items: {
    run: {
      label: 'عملية',
      tip: 'فحص أو إصلاح واحد: متى جرى، ومن بدأه، وحالته، وأعداده.',
      body: 'الفحص لا يغيّر شيئًا. والإصلاح يكتب بريد الحساب في الملفات المختلفة ويزيله من القنوات التي تحمل نسخة منه. اعرض التقرير لترى كل سجل. ويمكن إعادة محاولة العملية الفاشلة.',
    },
  },
};

export default profileEmails;
