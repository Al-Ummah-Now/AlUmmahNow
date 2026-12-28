/** Phones: see caption-size-cases.ts */
import { captionSizeTests } from './caption-size-cases';

captionSizeTests([
  { name: 'portrait 320', width: 320, height: 640, sample: 'exact' },
  { name: 'portrait 360', width: 360, height: 740, sample: 'exact' },
  { name: 'portrait 390', width: 390, height: 844, sample: 'exact' },
  { name: 'landscape', width: 740, height: 360 },
  { name: 'fullscreen portrait', width: 390, height: 844, fullscreen: true },
  { name: 'fullscreen landscape', width: 740, height: 360, fullscreen: true },
  { name: 'short', width: 390, height: 844, tall: true },
  { name: 'embed', width: 390, height: 220, embed: true },
]);
