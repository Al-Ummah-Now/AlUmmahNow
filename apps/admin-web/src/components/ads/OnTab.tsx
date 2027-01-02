'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { currentSubPage } from '@/components/shell/nav-model';

/** Shows its children on the area's tabs only, not on the pages under them that are no tab. */
export function OnTab({ area, children }: { area: string; children: ReactNode }) {
  return currentSubPage(area, usePathname()) ? children : null;
}
