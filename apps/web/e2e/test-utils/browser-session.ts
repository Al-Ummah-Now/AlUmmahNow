// Playwright exposes wire-encoded cookies. Decode each one the way Next's
// request cookie store does before asking the production codec for the session.
import { isSessionCookieName, LEGACY_RETIRED_COOKIE, readSessionValue } from '../../src/lib/auth/session-cookie';

export { isSessionCookieName, LEGACY_RETIRED_COOKIE };

export function browserSessionValue(cookies: { name: string; value: string }[]): string | undefined {
  const jar = new Map(cookies.filter(c => isSessionCookieName(c.name) || c.name === LEGACY_RETIRED_COOKIE).map(c => {
    let value = c.value;
    try { value = decodeURIComponent(value); } catch { /* fixture stored plain JSON */ }
    return [c.name, { name: c.name, value }];
  }));
  return readSessionValue({ get: name => jar.get(name), getAll: () => [...jar.values()] });
}
