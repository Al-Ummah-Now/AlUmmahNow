import { requireTab } from '@/lib/area-access';
import { NewIncidentForm } from '../StatusAdmin';

export const dynamic = 'force-dynamic';

/** Status › New incident: posts an incident or schedules maintenance on the public status page (en + ar). */
export default async function StatusNewPage() {
  if (!(await requireTab('/status', 'new'))) return null;
  return <NewIncidentForm />;
}
