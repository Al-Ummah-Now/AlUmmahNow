'use client';
/** The live player of the watch page and Studio over a fixture stream or its recording (e2e/player/live-pieces.spec.ts). */
import { LivePlayer } from '@/components/live/LivePlayer';

export function LiveHarness({ src, lang }: { src: string; lang: 'en' | 'ar' }) {
  return (
    <main className="mx-auto max-w-2xl p-4">
      <LivePlayer src={`/__player-fixtures/live/${encodeURIComponent(src)}`} lang={lang} label="Live fixture" autoplay muted />
    </main>
  );
}
