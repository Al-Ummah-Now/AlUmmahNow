/**
 * The admin's texts in both languages. Import them only as '@/i18n/dictionaries' (test/dictionaries.test.ts):
 * in a build the server gets dictionaries.server.ts under that name (next.config.ts), so the Worker
 * holds these ~1.6 MB once.
 */
import type { Locale } from './config';
import en, { type Messages } from './messages/en';
import ar from './messages/ar';

export const dictionaries: Readonly<Record<Locale, Messages>> = { en, ar };
