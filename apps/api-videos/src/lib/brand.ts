/**
 * The brand of a request's, message's or run's `env` (packages/tenancy), in the forms this Worker needs.
 * Nothing here falls back to another brand's host: a brand without one is a configuration error.
 */
import { brandName, brandOfEnv, brandOriginOfEnv, type Brand, type TenantApp } from '@al-ummah/tenancy';

function originOrThrow(env: object, app: TenantApp): string {
	const origin = brandOriginOfEnv(env, app);
	if (!origin) throw new Error(`The brand "${brandName(brandOfEnv(env), 'en')}" has no ${app} host`);
	return origin;
}

/** `https://images…`: where the brand's uploaded images are served. */
export const imagesOrigin = (env: object): string => originOrThrow(env, 'images');

/** The brand's videos site and its API, for links when no setting names them. */
export const videosWebOrigin = (env: object): string => originOrThrow(env, 'web');
export const videosApiOrigin = (env: object): string => originOrThrow(env, 'api');

/** The English `error` text of a refusal that names the brand (clients show the localized `message`). */
export const channelSuspendedError = (env: object): string => `This channel is suspended on ${brandName(brandOfEnv(env), 'en')} videos`;

/** The brand's name in file names: `al-ummah-now`. */
export const brandSlug = (env: object): string => brandName(brandOfEnv(env), 'en').toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** A compact form of the brand's name for a User-Agent: `AlUmmahNow`. */
export const brandToken = (brand: Brand): string => brandName(brand, 'en').replace(/[^A-Za-z0-9]/g, '');
