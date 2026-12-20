import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/** Captions & translation › Quran editions: the Quran Foundation translation edition per language that translated caption tracks show. */
export default async function CaptionQuranPage() {
  if (!(await requireTab('/captions-settings', 'quran'))) return null;
  return <CaptionSettingsTab tab="quran" />;
}
