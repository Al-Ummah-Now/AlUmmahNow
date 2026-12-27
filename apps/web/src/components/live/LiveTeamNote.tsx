/** What the channel's team should know of its stream: visitors don't see it. Nothing on what everyone sees. */
import { LIVE_WATCH_AR, LIVE_WATCH_EN, type LiveStream } from '@al-ummah/shared-types';
import { Lock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';

export function LiveTeamNote({ stream, lang }: { stream: Pick<LiveStream, 'isPrivate' | 'notStarted' | 'noRecording'>; lang: 'en' | 'ar' }) {
  if (!stream.isPrivate && !stream.notStarted && !stream.noRecording) return null;
  const text = lang === 'ar' ? LIVE_WATCH_AR : LIVE_WATCH_EN;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--fanous-color-text-secondary)]" data-testid="live-team-note">
      {stream.isPrivate && (
        <Badge variant="outline" className="gap-1" data-testid="live-private-mark">
          <Lock className="h-3 w-3" aria-hidden="true" />
          {text.private}
        </Badge>
      )}
      <span>{stream.noRecording ? text.noRecording : text.privateNote}</span>
    </div>
  );
}
