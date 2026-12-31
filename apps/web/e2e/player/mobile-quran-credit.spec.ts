/** Phones: see quran-credit-cases.ts */
import { quranCreditTests } from './quran-credit-cases';

quranCreditTests([
  { name: 'portrait', width: 390, height: 844 },
  { name: 'small portrait', width: 320, height: 640 },
  { name: 'landscape', width: 740, height: 360 },
  { name: 'fullscreen portrait', width: 390, height: 844, fullscreen: true },
  { name: 'fullscreen landscape', width: 740, height: 360, fullscreen: true },
  { name: 'short', width: 390, height: 844, tall: true },
]);
