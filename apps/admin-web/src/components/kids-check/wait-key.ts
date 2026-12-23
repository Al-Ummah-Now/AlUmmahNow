import type { KidsWaitReason } from '@al-ummah/shared-types';

/** Which words say why a check waits. Here and not in parts.tsx: the list page calls it on the server. `transcriptLine`: no caption job was started for it yet. */
export const kidsWaitKey = (waitReason: KidsWaitReason | null, transcriptJob: string | null) => (waitReason === 'transcript' && !transcriptJob ? 'transcriptLine' : (waitReason ?? 'queued'));
