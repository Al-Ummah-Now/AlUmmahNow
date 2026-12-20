import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';

export const dynamic = 'force-dynamic';

/**
 * Captions & translation › DeepL key: the platform's DeepL API key with its own Save key, Test key and Remove (super
 * admins change it, other admins read its state). Its own tab because a page ends at its Save (owner 2026-12-20).
 */
export default async function CaptionDeeplKeyPage() {
  if (!(await requireTab('/captions-settings', 'deepl-key'))) return null;
  return <CaptionSettingsTab tab="deepl-key" />;
}
