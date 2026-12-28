'use client';

import type { ComponentProps } from 'react';
import { endCollaboration, moreCollaborations } from '@/lib/api/content';
import { CollaborationsPanel } from './CollaborationsPanel';

/** The collaborations with their API calls (the panel takes them as props, so it renders without the API client). */
export function CollaborationsCard(props: Omit<ComponentProps<typeof CollaborationsPanel>, 'more' | 'end'>) {
  return <CollaborationsPanel {...props} more={moreCollaborations} end={endCollaboration} />;
}
