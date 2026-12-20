import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/** Captions & translation › Translation: the target languages (and which are automatic), the per-video cap, the models and DeepL (its API key is the DeepL key tab). */
export default async function CaptionTranslationPage() {
  if (!(await requireTab('/captions-settings', 'translation'))) return null;
  return <CaptionSettingsTab tab="translation" />;
}
