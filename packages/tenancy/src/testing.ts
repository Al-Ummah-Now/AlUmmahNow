/** A made-up brand for tests: nothing of Al Ummah Now may show on its pages or emails. */
import { registerTestTenant } from './registry.ts';
import type { Tenant, TenantApp } from './types.ts';

const APPS: TenantApp[] = ['web', 'api', 'admin', 'adminApi', 'realtime', 'media', 'live', 'images', 'shortLinks', 'status', 'mcp', 'auth', 'profile', 'authAdmin', 'www', 'cms'];
const hosts = (tier: string) => Object.fromEntries(APPS.map((app) => [app, `${app.toLowerCase()}.${tier}palmgrove.test`]));

export const MADE_UP_TENANT: Tenant = {
  id: 'palmgrove',
  status: 'active',
  bindingSuffix: 'PALMGROVE',
  zones: ['palmgrove.test'],
  brand: {
    name: { en: 'Palm Grove', ar: 'بستان النخيل' },
    site: 'palmgrove.test',
    domains: { production: hosts(''), stage: hosts('stage.'), qa: hosts('qa.') },
    channelSites: { production: 'sites.palmgrove.test', stage: 'sites.stage.palmgrove.test', qa: 'sites.qa.palmgrove.test' },
    logo: { mark: '/p/mark.webp', markSrcSet: '/p/mark.webp 1x', large: '/p/large.webp', full: '/p/full.png', shareImage: '/p/share.jpg', email: 'https://www.palmgrove.test/mail.png' },
    icons: { favicon: '/p/icon.ico', appleTouch: '/p/touch.png', icon192: '/p/192.png', icon512: '/p/512.png' },
    email: { from: 'Palm Grove <hello@palmgrove.test>', support: 'hello@palmgrove.test' },
    apps: { apple: { viewer: 'test.palmgrove.viewer' }, android: { viewer: 'test.palmgrove.app' } },
  },
};

/** Adds the made-up tenant to the registry; returns its removal. */
export const registerMadeUpTenant = (): (() => void) => registerTestTenant(MADE_UP_TENANT);

/** An env as the made-up tenant's requests get it. */
export const madeUpEnv = <E extends object>(env: E = {} as E): E => ({ ...env, [Symbol.for('aun.tenant')]: MADE_UP_TENANT.id });

const OURS = /.{0,40}(?:al[\s_-]?ummah[\s_-]?now|alummahnow|لأمة\sالآن).{0,40}/giu;

/** Where a text still names Al Ummah Now or one of its domains, with a little around it. */
export const alUmmahNowIn = (text: string): string[] => text.match(OURS) ?? [];
