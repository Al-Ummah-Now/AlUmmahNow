/**
 * Addresses of the sign-in account's own pages (Story 29.16). The profile app shows the email
 * address, passkeys and connected apps; the auth server itself serves the password change and the
 * session list. Each page takes `lang`. A link whose app has no address here is left out.
 */
export type AccountLinkId = 'email' | 'password' | 'passkeys' | 'sessions' | 'connections';

export interface AccountLink {
  id: AccountLinkId;
  href: string;
}

const ORDER: readonly AccountLinkId[] = ['email', 'password', 'passkeys', 'sessions', 'connections'];

const trim = (url: string) => url.replace(/\/+$/, '');

export function accountLinks(opts: {
  profileUrl: string;
  authUrl: string;
  lang: string;
  /** The profile app hides its connected apps section from people who can't connect any */
  connectedApps: boolean;
}): AccountLink[] {
  const lang = opts.lang === 'ar' ? 'ar' : 'en';
  const profile = opts.profileUrl && `${trim(opts.profileUrl)}/?lang=${lang}`;
  const auth = trim(opts.authUrl);
  const sessions = `/settings/sessions?lang=${lang}`;
  const hrefs: Record<AccountLinkId, string> = {
    email: profile,
    // Once the new password is saved, auth sends the browser to redirect_uri: a path of its own
    password: auth && `${auth}/password/change?lang=${lang}&redirect_uri=${encodeURIComponent(sessions)}`,
    passkeys: profile && `${profile}#passkeys`,
    sessions: auth && `${auth}${sessions}`,
    connections: opts.connectedApps ? profile && `${profile}#connections` : '',
  };
  return ORDER.map((id) => ({ id, href: hrefs[id] })).filter((link) => link.href !== '');
}
