/** Card and sign help for the Playlists page, Arabic: the same keys as playlists.en.ts. */
import type en from './playlists.en';
import type { DeepStringRecord } from './types';

const playlists: DeepStringRecord<typeof en> = {
  area: {
    title: 'قوائم التشغيل',
    intro: 'كل قائمة تشغيل في الموقع، مع ظهورها والقناة أو الحساب الذي تتبعه.',
  },
  items: {
    visibility: {
      label: 'الظهور',
      tip: 'عامة: يستطيع أي أحد أن يجدها. غير مُدرجة: لمن معه الرابط فقط. خاصة: لمالكها فقط.',
      body: 'يختار المالك ظهور القائمة. والقائمة غير المُدرجة لا تظهر في القناة ولا في البحث، لكن أي أحد معه رابطها يستطيع فتحها.',
    },
    personal: {
      label: 'حساب شخصي',
      tip: 'تتبع قائمة التشغيل هذه حساب شخص، لا قناة.',
      body: 'يستطيع الشخص إنشاء قوائم في حسابه دون حاجة إلى قناة. وقائمة القناة تُظهر اسم القناة بدلًا من ذلك.',
    },
  },
};

export default playlists;
