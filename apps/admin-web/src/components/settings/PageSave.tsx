import type { ReactNode } from 'react';

/**
 * The end of a page (owner 2026-12-20: "if you have Save under a section then that is the end of that page"). Holds
 * the page's one Save, with its status and error above the button. Nothing renders after it: history, related
 * settings, tables and other cards go above the form or on their own tab. test/save-ends-page.test.ts checks every
 * page for it.
 */
export function PageSave({ children, row = false, className = '' }: { children: ReactNode; /** Everything on one line (a bar), wrapping on a phone */ row?: boolean; className?: string }) {
  return (
    <div data-save-bar="" className={`mt-6 ${row ? 'flex flex-wrap items-center gap-3' : 'space-y-3'} ${className}`}>
      {children}
    </div>
  );
}
