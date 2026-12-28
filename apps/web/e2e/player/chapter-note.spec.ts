/** Desktop browsers, phone-width windows included: see chapter-note-cases.ts */
import { chapterNoteTests } from './chapter-note-cases';

chapterNoteTests([
  { name: 'wide', width: 1280, height: 800, room: true },
  { name: 'phone width', width: 390, height: 700, room: true },
  { name: 'fullscreen', width: 1280, height: 800, fullscreen: true },
]);
