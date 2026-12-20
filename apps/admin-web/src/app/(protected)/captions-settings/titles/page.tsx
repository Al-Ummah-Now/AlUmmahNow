import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/** Captions & translation › Titles & descriptions: the Translate button beside titles and descriptions (its daily limit and budget) and the viewer-side switches. */
export default async function CaptionTitlesPage() {
  if (!(await requireTab('/captions-settings', 'titles'))) return null;
  return <CaptionSettingsTab tab="titles" />;
}
