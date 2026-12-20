import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The end of a page or dialog (owner 2026-12-20: "if you have Save under a section then that is the end of that
 * page"). Holds the one Save, with its status before the button. Nothing renders after it: lists, previews and other
 * cards go above it. `bar` keeps it in view at the bottom of the screen while a long page scrolls, above the phone's
 * tab bar (56px).
 * src/__tests__/save-ends-page.test.ts checks every page for it.
 */
export function PageSave({ children, bar = false, className, testId }: { children: ReactNode; bar?: boolean; className?: string; testId?: string }) {
  return (
    <div
      data-save-bar=""
      data-testid={testId}
      className={cn('flex flex-wrap items-center gap-3', bar && 'sticky bottom-[calc(56px+env(safe-area-inset-bottom))] z-20 border-t border-border bg-background py-3 lg:bottom-0', className)}
    >
      {children}
    </div>
  );
}
