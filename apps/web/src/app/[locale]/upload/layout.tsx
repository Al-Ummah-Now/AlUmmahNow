import type { ReactNode } from 'react';

/** A work tool, as Studio is: the same plain work area across the page, no street lights behind its text (theme/fawanees.css) */
export default function UploadLayout({ children }: { children: ReactNode }) {
  return <div className="studio-frame">{children}</div>;
}
