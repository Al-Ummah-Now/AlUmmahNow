import { serializeForInlineScript } from '@/lib/security/csp';

/**
 * Inline in <head>: a tab opened by our own app (Android names it in the referrer) is marked before the first paint, and
 * theme/open-in-app.css leaves the bar out there.
 */
export const fromAppScript = (packageName: string): string =>
  `if((document.referrer+'/').indexOf(${serializeForInlineScript(`android-app://${packageName}/`)})===0)document.documentElement.setAttribute('data-from-app','');`;
