/** Who may see a live stream by its id: one rule for the stream, its state, and what hangs on it (its cover). */
import { featureGate, liveRecordingWithheld } from '@al-ummah/shared-types';
import { canManageLiveStream } from '../channelAccess';
import { isPremiere } from './premieres';
import type { LiveStreamRecord } from './streams';

/** Whoever manages it (the owner, or a channel member with live.manage, docs/specs/CHANNEL-ROLES.md) always may. */
export async function maySeeStream(env: unknown, stream: LiveStreamRecord | null, userId: string | null | undefined): Promise<boolean> {
	if (!stream) return false;
	if (userId && (await canManageLiveStream(env as never, stream, userId))) return true;
	if (stream.isPrivate || stream.isHidden) return false;
	// A scheduled premiere is its team's only while premieres are off (wiki E17 §3.1)
	if (isPremiere(stream) && stream.status === 'scheduled' && !(await featureGate(env as never, 'livePremieres').catch(() => ({ on: false }))).on) return false;
	// A recording held for review (or rejected) reaches its owner only, like a held video (VR9)
	return !liveRecordingWithheld(stream);
}
