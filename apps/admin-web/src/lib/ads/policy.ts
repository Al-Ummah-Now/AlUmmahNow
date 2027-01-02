/** "What we refuse" (wiki AUN-ADS §10), as the owner approved it. A change to it is the owner's. */
import type { AdText } from '@al-ummah/shared-types';

interface PolicyPart {
  id: 'refused' | 'proof' | 'pictures' | 'words' | 'who';
  title: AdText;
  items: readonly AdText[];
}

const x = (en: string, ar: string): AdText => ({ en, ar });

export const AD_POLICY: readonly PolicyPart[] = [
  {
    id: 'refused',
    title: x('Refused', 'مرفوض'),
    items: [
      x('Interest-based loans, cards, banking or insurance', 'القروض والبطاقات والبنوك والتأمين القائمة على الربا'),
      x('Gambling, betting and lotteries', 'القمار والمراهنات واليانصيب'),
      x('Alcohol, tobacco, vapes and drugs', 'الخمر والتبغ والسجائر الإلكترونية والمخدرات'),
      x('Pork, and food that is not halal', 'لحم الخنزير والطعام غير الحلال'),
      x('Music, concerts, films and series', 'الموسيقى والحفلات والأفلام والمسلسلات'),
      x('Immodest images or clothing', 'الصور والملابس غير المحتشمة'),
      x('Dating', 'المواعدة'),
      x('Fortune-telling, magic and amulets', 'الكهانة والسحر والتمائم'),
      x('Weapons', 'الأسلحة'),
      x('Trading, crypto and get-rich offers', 'التداول والعملات الرقمية وعروض الثراء السريع'),
      x('Medical claims and weight loss', 'الادعاءات الطبية وإنقاص الوزن'),
      x('Politics, parties and elections', 'السياسة والأحزاب والانتخابات'),
      x('Content that attacks Muslims, a scholar, a people or another group', 'ما يطعن في المسلمين أو في عالم أو شعب أو جماعة'),
      x('Anything aimed at children under 13', 'كل ما يستهدف من هم دون الثالثة عشرة'),
      x('Anything misleading', 'كل ما فيه تضليل'),
    ],
  },
  {
    id: 'proof',
    title: x('Extra proof first', 'يحتاج إلى إثبات أولًا'),
    items: [
      x('Charities: their registration and how the money is used', 'الجمعيات الخيرية: تسجيلها وكيف يُصرف المال'),
      x('Halal investment: named scholars and a licence', 'الاستثمار الحلال: علماء بأسمائهم وترخيص'),
      x('Hajj and Umrah travel: a licence', 'رحلات الحج والعمرة: ترخيص'),
      x('Schools and courses: who teaches', 'المدارس والدورات: من يدرّس'),
    ],
  },
  {
    id: 'pictures',
    title: x('Pictures', 'الصور'),
    items: [
      x('Objects and places first', 'الأشياء والأماكن أولًا'),
      x('Women in good hijab, younger women in niqab; women smile rather than laugh', 'النساء بحجاب ساتر، والشابات بالنقاب؛ والمرأة تبتسم ولا تضحك'),
      x('No close-ups made to attract', 'لا لقطات قريبة يُراد بها لفت النظر'),
      x('No real person without written permission', 'لا صورة لشخص حقيقي دون إذن مكتوب'),
      x('No generated picture shown as real work', 'لا صورة مولّدة تُعرض على أنها عمل حقيقي'),
    ],
  },
  {
    id: 'words',
    title: x('Words', 'الكلام'),
    items: [
      x('Plain and true', 'واضح وصادق'),
      x('No “hurry”, no pressure, no guilt, no countdown', 'بلا استعجال ولا ضغط ولا إشعار بالذنب ولا عدّ تنازلي'),
      x('No promise of reward from Allah for paying', 'بلا وعد بالأجر من الله مقابل الدفع'),
      x('Every ad must suit a 13-year-old', 'يجب أن يناسب كل إعلان من عمره ثلاث عشرة سنة'),
    ],
  },
  {
    id: 'who',
    title: x('Who decides', 'من يقرّر'),
    items: [
      x('One admin prepares an ad and another approves it', 'مشرف يُعدّ الإعلان ومشرف آخر يوافق عليه'),
      x('When they disagree, or it is not on this list, the owner decides and the list is updated', 'إذا اختلفا أو لم يكن الأمر في هذه القائمة، يقرّر المالك وتُحدَّث القائمة'),
    ],
  },
];
