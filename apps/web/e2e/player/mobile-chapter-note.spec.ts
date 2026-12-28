/** Phones: see chapter-note-cases.ts */
import { chapterNoteTests } from './chapter-note-cases';

chapterNoteTests([
  { name: 'portrait', width: 390, height: 844, room: true },
  { name: 'small portrait', width: 320, height: 640 },
  { name: 'landscape', width: 740, height: 360 },
  { name: 'fullscreen portrait', width: 390, height: 844, fullscreen: true },
  { name: 'fullscreen landscape', width: 740, height: 360, fullscreen: true },
]);
