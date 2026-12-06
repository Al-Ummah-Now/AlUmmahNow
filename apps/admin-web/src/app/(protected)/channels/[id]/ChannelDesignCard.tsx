'use client';

import type { ComponentProps } from 'react';
import { resetChannelDesign } from '@/lib/api/content';
import { ChannelDesignPanel } from './ChannelDesignPanel';

/** The Design panel with its reset call (the panel takes it as a prop, so it renders without the API client). */
export function ChannelDesignCard(props: Omit<ComponentProps<typeof ChannelDesignPanel>, 'reset'>) {
  return <ChannelDesignPanel {...props} reset={resetChannelDesign} />;
}
