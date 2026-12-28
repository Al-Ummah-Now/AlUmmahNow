/** Desktop browsers: see caption-size-cases.ts */
import { captionSizeTests } from './caption-size-cases';

captionSizeTests([
  { name: 'wide', width: 1280, height: 800, sample: 'proportion' },
  { name: 'phone width', width: 390, height: 700, sample: 'exact' },
  { name: 'fullscreen', width: 1280, height: 800, fullscreen: true },
  { name: 'embed', width: 800, height: 450, embed: true },
  { name: 'small embed', width: 320, height: 180, embed: true },
]);
