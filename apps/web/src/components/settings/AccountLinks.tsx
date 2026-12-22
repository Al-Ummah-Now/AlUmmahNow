'use client';

import { Fingerprint, KeyRound, Mail, MonitorSmartphone, Plug, type LucideIcon } from 'lucide-react';
import { SettingsLinkCard } from '@/components/settings/SettingsLinkCard';
import { useLanguage } from '@/hooks/useLanguage';
import { accountLinks, type AccountLinkId } from '@/lib/navigation/account-links';
import { getAuthProfileUrl, getAuthUrl } from '@/lib/runtime-config';

const ICONS: Record<AccountLinkId, LucideIcon> = {
  email: Mail,
  password: KeyRound,
  passkeys: Fingerprint,
  sessions: MonitorSmartphone,
  connections: Plug,
};

/** Settings → Sign-in and security: the pages of the sign-in account, which live outside this app. */
export function AccountLinks({ connectedApps }: { connectedApps: boolean }) {
  const { t, lang } = useLanguage();
  const copy = t.accountLinks;
  const links = accountLinks({ profileUrl: getAuthProfileUrl(), authUrl: getAuthUrl(), lang, connectedApps });
  if (links.length === 0) return null;
  const text: Record<AccountLinkId, [title: string, description: string]> = {
    email: [copy.email, copy.emailDescription],
    password: [copy.password, copy.passwordDescription],
    passkeys: [copy.passkeys, copy.passkeysDescription],
    sessions: [copy.sessions, copy.sessionsDescription],
    connections: [copy.connections, copy.connectionsDescription],
  };

  return (
    <section id="sign-in" aria-labelledby="account-links-title" className="mt-8" data-testid="account-links">
      <h2 id="account-links-title" className="street-plate text-lg font-semibold text-foreground">{copy.title}</h2>
      <p className="street-plate mt-1 mb-3 text-sm text-balance text-muted-foreground">{copy.description}</p>
      <ul className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {links.map(({ id, href }) => (
          <li key={id} data-account-link={id}>
            <SettingsLinkCard title={text[id][0]} description={text[id][1]} icon={ICONS[id]} href={href} newTabLabel={copy.opensInNewTab} testId="account-link" />
          </li>
        ))}
      </ul>
    </section>
  );
}
