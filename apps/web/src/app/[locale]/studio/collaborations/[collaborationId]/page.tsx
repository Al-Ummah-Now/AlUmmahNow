import { notFound, redirect } from 'next/navigation';
import type { CollaborationState } from '@al-ummah/shared-types';
import { StudioSignIn } from '@/components/studio/StudioSignIn';
import { apiRequestServerResult, buildApiUrl } from '@/lib/api/api-client';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { isValidContentId } from '@/lib/embed/params';
import { DEFAULT_LOCALE } from '@/lib/i18n/locales';
import { isLocaleSupported } from '@/lib/i18n/utils';
import { encodePathSegment } from '@/lib/security/safe-input';
import { getStudioChannels } from '@/lib/studio/server';

export const metadata = { robots: { index: false, follow: false } };

/** /studio/collaborations/{id}: an invitation link or notice. Opens Content > Collaborations of the invited channel; not found for anyone else. */
export default async function StudioCollaborationPage({ params }: { params: Promise<{ locale: string; collaborationId: string }> }) {
  const { locale: rawLocale, collaborationId } = await params;
  if (!isValidContentId(collaborationId)) notFound();
  const locale = isLocaleSupported(rawLocale) ? rawLocale : DEFAULT_LOCALE;
  if (!(await getStudioChannels())) return <StudioSignIn locale={locale} returnTo={`/${locale}/studio/collaborations/${collaborationId}`} />;
  const result = await apiRequestServerResult<{ data?: { state: CollaborationState; channel: { id: string } } }>(
    // Also while the feature is off, and for someone without a role on the invited channel
    { method: 'GET', url: buildApiUrl(`/api/collaborations/${encodeURIComponent(collaborationId)}`), functionName: 'getCollaboration', expectedStatuses: [404] },
    getServerAuthContext,
    true,
  );
  const found = result.data?.data;
  const channelId = found?.channel ? encodePathSegment(found.channel.id) : null;
  if (!channelId) {
    // Not an answer about the invitation: the error page offers to try again
    if (!result.status || result.status >= 500) throw new Error(`The collaboration was not read: ${result.status}`);
    notFound();
  }
  redirect(`/${locale}/studio/${channelId}/content/collaborations?${found!.state === 'accepted' ? 'view=joined&' : ''}open=${collaborationId}`);
}
