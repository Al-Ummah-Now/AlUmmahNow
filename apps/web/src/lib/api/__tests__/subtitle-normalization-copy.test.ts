import { AR_TRANSLATIONS, EN_TRANSLATIONS, fillTemplate } from '@al-ummah/shared-types';

it.each([
  [1, 'One very long caption line was split into shorter lines.', 'قُسِّم سطر ترجمة طويل جدًا إلى أسطر أقصر.'],
  [2, '2 very long caption lines were split into shorter lines.', 'قُسِّم سطرا ترجمة طويلان جدًا إلى أسطر أقصر.'],
  [3, '3 very long caption lines were split into shorter lines.', 'قُسِّمت ٣ أسطر ترجمة طويلة جدًا إلى أسطر أقصر.'],
  [11, '11 very long caption lines were split into shorter lines.', 'قُسِّم ١١ سطرًا من أسطر الترجمة الطويلة جدًا إلى أسطر أقصر.'],
  [100, '100 very long caption lines were split into shorter lines.', 'قُسِّم ١٠٠ سطر ترجمة طويل جدًا إلى أسطر أقصر.'],
])('formats the caption notice for %i in English and Arabic', (count, en, ar) => {
  expect(fillTemplate('en', EN_TRANSLATIONS.subtitle.longCuesSplit, { count })).toBe(en);
  expect(fillTemplate('ar', AR_TRANSLATIONS.subtitle.longCuesSplit, { count })).toBe(ar);
});
