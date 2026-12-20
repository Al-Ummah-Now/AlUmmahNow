import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/** Captions & translation › History: the recent changes to these settings, who made them and when. */
export default async function CaptionHistoryPage() {
  if (!(await requireTab('/captions-settings', 'history'))) return null;
  return <CaptionSettingsTab tab="history" />;
}
