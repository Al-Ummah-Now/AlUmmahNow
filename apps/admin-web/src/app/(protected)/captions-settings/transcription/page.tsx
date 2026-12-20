import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/** Captions & translation › Transcription: the speech-to-text model, the spoken language, automatic transcription and its length limit, and the fixed limits. */
export default async function CaptionTranscriptionPage() {
  if (!(await requireTab('/captions-settings', 'transcription'))) return null;
  return <CaptionSettingsTab tab="transcription" />;
}
