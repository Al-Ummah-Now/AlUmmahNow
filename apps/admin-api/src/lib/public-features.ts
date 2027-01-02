/**
 * GET /public/features: which optional public-site features can work right now, for the www
 * server (AlUmmahNowUI apps/www src/lib/features.ts). A feature that can't work is left out of the
 * sites entirely: no footer section, no page (404), no "not working right now" text.
 *
 *   newsletter: the sign-up form can deliver its confirmation email: the Resend key is bound, the
 *               mail queue is bound, and www has the internal key to reach /internal/newsletter.
 *
 *               And the Features page's newsletter switch is on (FEAT-4, wiki AUN-FEATURES §5.3).
 *
 *   stores: the public store pages of the brand's released apps (packages/tenancy `brand.stores`), on
 *           production only and left out when there are none. They don't follow the appDownloads switch:
 *           it is about the files we host.
 *
 * GET /public/features/ads: { ads: true | false | null }, the `ads` switch alone, for the videos site's report page: it
 * takes reports of ads only while it is on, and must not wait for the rest. Null: nobody can say right now.
 *
 * Nothing secret. When a feature is off, its /internal routes answer
 * 404 { success: false, code: 'feature_off' } (unsubscribe always keeps working).
 */
import type { Context } from 'hono';
import { readFeatureSwitches } from '@al-ummah/shared-types';
import { adsOn } from './ads/reports';
import { brandOfEnv, storeListings, type StoreListing } from '@al-ummah/tenancy';
import type { AdminBindings } from '../base/types';

export interface PublicFeatures {
  newsletter: boolean;
  appDownloads: boolean;
  stores?: StoreListing[];
}

type SecretBinding = string | { get(): Promise<string> } | undefined;

async function hasSecret(binding: SecretBinding): Promise<boolean> {
  if (typeof binding === 'string') return binding.length > 0;
  try {
    return !!(await binding?.get());
  } catch {
    return false;
  }
}

export type FeaturesEnv = Pick<AdminBindings, 'RESEND_API_KEY' | 'INTERNAL_API_KEY' | 'CONTACT_MAIL_QUEUE'> & {
  ENVIRONMENT?: string;
  SEARCH_DB?: unknown;
  FEATURES_FORCE_OFF?: string;
  VIDEOS?: { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
  VIDEOS_API_URL?: string;
};

/** The newsletter can send: the Resend key, the mail queue and the internal key are bound. */
export async function newsletterConfigured(env: FeaturesEnv): Promise<boolean> {
  if (!env.CONTACT_MAIL_QUEUE) return false;
  const [resend, internal] = await Promise.all([hasSecret(env.RESEND_API_KEY), hasSecret(env.INTERNAL_API_KEY)]);
  return resend && internal;
}

/** Configured and switched on (an unreadable switch table keeps the default: on). */
export async function newsletterAvailable(env: FeaturesEnv): Promise<boolean> {
  const [configured, switches] = await Promise.all([
    newsletterConfigured(env),
    readFeatureSwitches(env).catch(() => null),
  ]);
  return configured && (switches ? switches.effective.newsletter : true);
}

/**
 * Public download pages/links follow BOTH the `appDownloads` feature switch (default OFF) AND a
 * non-empty visible catalogue from api-videos (`GET /api/v1/app-config/downloads`), so enabling
 * the switch before any release is marked visible never leaves a hollow page or dead link.
 */
export async function appDownloadsAvailable(env: FeaturesEnv): Promise<boolean> {
  const switches = await readFeatureSwitches(env).catch(() => null);
  if (!switches || switches.effective.appDownloads !== true) return false;
  try {
    let res: Response | null = null;
    if (env.VIDEOS) {
      res = await env.VIDEOS.fetch('https://videos.internal/api/v1/app-config/downloads');
    } else if (env.VIDEOS_API_URL) {
      res = await fetch(`${env.VIDEOS_API_URL.replace(/\/$/, '')}/api/v1/app-config/downloads`, {
        signal: AbortSignal.timeout(4000),
      });
    }
    if (!res || !res.ok) return false;
    const body = (await res.json().catch(() => null)) as { files?: unknown } | null;
    return Array.isArray(body?.files) && body.files.length > 0;
  } catch {
    return false;
  }
}

export async function publicFeatures(env: FeaturesEnv): Promise<PublicFeatures> {
  const [newsletter, appDownloads] = await Promise.all([
    newsletterAvailable(env),
    appDownloadsAvailable(env),
  ]);
  const stores = storeListings(brandOfEnv(env), env.ENVIRONMENT);
  return { newsletter, appDownloads, ...(stores.length ? { stores } : {}) };
}

export const FEATURE_OFF = { success: false, code: 'feature_off' } as const;

/** The GET /public/features handler (src/index.ts): short-lived at the edge, like /public/site-theme. */
export async function publicFeaturesRoute(c: Context): Promise<Response> {
  return c.json(await publicFeatures(c.env as FeaturesEnv), 200, { 'Cache-Control': 'public, max-age=30' });
}

export async function publicAdsRoute(c: Context): Promise<Response> {
  const ads = await adsOn(c.env as object);
  return c.json({ ads }, 200, { 'Cache-Control': ads === null ? 'no-store' : 'public, max-age=30' });
}
