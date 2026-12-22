import { accountLinks } from '../account-links';

const base = { profileUrl: 'https://profile.auth.example.test/', authUrl: 'https://auth.example.test', lang: 'en', connectedApps: true };
const byId = (opts: Partial<typeof base>) => Object.fromEntries(accountLinks({ ...base, ...opts }).map((l) => [l.id, l.href]));

describe('accountLinks', () => {
  it('gives every section its own address, in the page language', () => {
    expect(byId({ lang: 'ar' })).toEqual({
      email: 'https://profile.auth.example.test/?lang=ar',
      password: 'https://auth.example.test/password/change?lang=ar&redirect_uri=%2Fsettings%2Fsessions%3Flang%3Dar',
      passkeys: 'https://profile.auth.example.test/?lang=ar#passkeys',
      sessions: 'https://auth.example.test/settings/sessions?lang=ar',
      connections: 'https://profile.auth.example.test/?lang=ar#connections',
    });
  });

  it('leaves connected apps out for people who cannot connect any', () => {
    expect(byId({ connectedApps: false })).not.toHaveProperty('connections');
  });

  it('leaves out the links of an app without an address', () => {
    expect(Object.keys(byId({ authUrl: '' }))).toEqual(['email', 'passkeys', 'connections']);
    expect(Object.keys(byId({ profileUrl: '' }))).toEqual(['password', 'sessions']);
    expect(accountLinks({ ...base, profileUrl: '', authUrl: '' })).toEqual([]);
  });
});
