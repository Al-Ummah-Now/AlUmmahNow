/**
 * "Not interested" videos as one short string (Epic 29.11, #372): a signed-out device's list, kept by the web
 * in the `aun_ni` cookie and sent by its server to api-videos as `X-Not-Interested`, so its suggestions leave
 * them out. Newest first, joined with `.`: `v<id>`, or `V` and 22 characters when the id is a UUID. At most
 * MAX_GUEST_NOT_INTERESTED, which keeps it near a kilobyte; signed in, the account keeps more.
 */
import { UUID, packUuid, unpackUuid } from './uuid-pack';

/** Most videos a device keeps signed out: what fits a cookie. A newer one replaces the oldest. */
export const MAX_GUEST_NOT_INTERESTED = 50;

/** The header the web's server sends api-videos with a signed-out viewer's list. */
export const NOT_INTERESTED_HEADER = 'X-Not-Interested';

/** Video ids as the platform makes them (also what the API accepts). */
export const NOT_INTERESTED_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function encodeNotInterested(ids: readonly string[]): string {
  return [...new Set(ids)]
    .filter((id) => NOT_INTERESTED_ID.test(id))
    .slice(0, MAX_GUEST_NOT_INTERESTED)
    .map((id) => (UUID.test(id) ? `V${packUuid(id)}` : `v${id}`))
    .join('.');
}

export function decodeNotInterested(value: string | null | undefined): string[] {
  if (!value) return [];
  const out = new Set<string>();
  for (const part of value.split('.').slice(0, MAX_GUEST_NOT_INTERESTED)) {
    const rest = part.slice(1);
    const id = part[0] === 'V' ? unpackUuid(rest) : part[0] === 'v' ? rest : null;
    if (id && NOT_INTERESTED_ID.test(id)) out.add(id);
  }
  return [...out];
}
