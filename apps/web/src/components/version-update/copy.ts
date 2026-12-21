// The admin site reads this file too, so it fills the brand itself (as lib/brand.ts brandedCopy does)
import { pageCopy } from '@al-ummah/tenancy';

const copy = {
  en: {
    ready: (app: string) => `A new version of ${app} is ready.`,
    site: '{brand}',
    admin: 'Videos admin',
    reload: 'Reload',
    whatsNew: "What's new",
    later: 'Later',
    discard: 'Reloading will discard your unsaved changes.',
  },
  ar: {
    ready: (app: string) => `إصدار جديد من ${app} جاهز.`,
    site: '{brand}',
    admin: 'إدارة المرئيات',
    reload: 'أعِد التحميل',
    whatsNew: 'ما الجديد',
    later: 'لاحقًا',
    discard: 'ستفقد تغييراتك غير المحفوظة عند إعادة التحميل.',
  },
};

export const versionCopy = {
  get en() {
    return pageCopy(copy.en, 'en');
  },
  get ar() {
    return pageCopy(copy.ar, 'ar');
  },
};
