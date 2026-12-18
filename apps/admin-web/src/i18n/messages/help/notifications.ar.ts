/** Card and sign help for the admin's own notifications, Arabic: the same keys as notifications.en.ts. */
import type en from './notifications.en';
import type { DeepStringRecord } from './types';

const notifications: DeepStringRecord<typeof en> = {
  area: {
    title: 'الإشعارات',
    intro: 'إشعاراتك في الإدارة: تنبيهات التكاليف، والأخطاء والإجراءات، ورسائل التواصل، والبلاغات، والموافقات، وطلبات الفئات.',
  },
  items: {
    list: {
      label: 'الإشعارات',
      tip: 'كل إشعاراتك، الأحدث أولًا، مع موضوع كل منها ورابط إليه.',
      body: 'علّم الإشعار مقروءًا أو غير مقروء، أو علّمها كلها مقروءة. ويمكنك أيضًا اختيار الأنواع التي تصلك في رسالة بريد كل ساعة.',
    },
  },
};

export default notifications;
