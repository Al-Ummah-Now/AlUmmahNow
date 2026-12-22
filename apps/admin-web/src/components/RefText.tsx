import { Children, type ReactNode } from 'react';

const REFERENCE = /(ERR-[A-Z0-9]{4}-[A-Z0-9]{4})/;

/** Text that may name an error reference: the reference stays on one line (a phone breaks it at its hyphens, #2616). */
export function RefText({ children }: { children: ReactNode }) {
  return Children.map(children, (child) =>
    typeof child === 'string' && REFERENCE.test(child)
      ? child.split(REFERENCE).map((part, i) => (i % 2 ? <bdi key={i} dir="ltr" className="whitespace-nowrap">{part}</bdi> : part))
      : child,
  );
}
