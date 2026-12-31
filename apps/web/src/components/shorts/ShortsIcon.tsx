import { createLucideIcon } from 'lucide-react';

/** A tall screen with a play mark: Shorts wherever they are named (the row on Home) */
export const ShortsIcon = createLucideIcon('shorts', [
  ['rect', { x: '6', y: '2.5', width: '12', height: '19', rx: '3', key: 'screen' }],
  ['path', { d: 'M10.3 8.8v6.4l5-3.2z', fill: 'currentColor', key: 'play' }],
]);
