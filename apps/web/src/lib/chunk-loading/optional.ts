import { reportError } from '@/lib/errors/reporter';

const Nothing = () => null;

/**
 * For `dynamic(() => optionalPart(import('./Extra')…))`: a small extra whose file cannot be loaded is left out,
 * and the failure is reported. Without this its error reaches the nearest error screen, which replaces the page.
 * Only for parts the page is complete without; anything the viewer asked for must show its own error.
 */
export function optionalPart<P>(part: Promise<React.ComponentType<P>>, name: string): Promise<React.ComponentType<P>> {
  return part.catch((error: unknown) => {
    reportError(error, { kind: 'chunk', extra: { optionalPart: name } });
    return Nothing;
  });
}
