/**
 * The visitor closed the "Open in app" bar. A cookie, so the server leaves the bar out and nothing flashes. It says only
 * that, so it needs no consent (docs/compliance/GDPR.md §4).
 */
export const OPEN_IN_APP_COOKIE = 'aun_open_in_app';
export const OPEN_IN_APP_CLOSED = 'closed';
export const OPEN_IN_APP_CLOSED_DAYS = 90;

export function rememberClosed(): void {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${OPEN_IN_APP_COOKIE}=${OPEN_IN_APP_CLOSED}; Path=/; Max-Age=${OPEN_IN_APP_CLOSED_DAYS * 86_400}; SameSite=Lax${secure}`;
}
