import { createRequire } from "node:module";
import path from "node:path";

// OpenAuth 1.2.4 uses jose 5.9.6. Keep its WebCrypto alias on that version.
// jose's default Node build verifies JWTs through node:crypto, and workerd's
// node:crypto EC support makes ES256 signature checks fail on Cloudflare
// ("signature verification failed" for valid tokens). Force jose's WebCrypto
// build, which is what the Workers runtime supports natively.
const requireFromHere = createRequire(import.meta.url);
const joseWebCrypto = path.join(
  requireFromHere.resolve("jose").replace(/dist[\\/].*$/, ""),
  "dist/browser/index.js",
);

import type { NextConfig } from 'next';
import { PAGE_TEXTS } from './src/i18n/page-texts';
import { brandHostSet, listTenants } from '@al-ummah/tenancy';

/** The build's release: first 12 characters of the commit (error reports, source maps). */
const RELEASE = (process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev').slice(0, 12);

/** Texts of a single page stay out of the browser's files: the page hands them over (src/i18n/PageTexts.tsx). */
const pageTexts = Object.fromEntries(
  Object.values(PAGE_TEXTS).flatMap((file) =>
    ['en', 'ar'].map((locale) => [`@/i18n/messages/${file}.${locale}`, { browser: './src/i18n/messages/none.ts', default: `./src/i18n/messages/${file}.${locale}.ts` }]),
  ),
);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // CI supplies a unique ID per build, which OpenNext also uses for skew routing.
  deploymentId: process.env.NEXT_DEPLOYMENT_ID || process.env.GITHUB_SHA || process.env.RELEASE_SHA,
  env: { NEXT_PUBLIC_BUILD_COMMIT: process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev',
        NEXT_PUBLIC_BUILD_VERSION: process.env.AUN_BUILD_VERSION || process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev',
        NEXT_PUBLIC_RELEASE: RELEASE },
  // Uploaded privately by scripts/release/upload-sourcemaps.ts and removed from the assets
  productionBrowserSourceMaps: true,
  transpilePackages: ['@al-ummah/shared-types'],

  // Channel avatars/covers and video thumbnails (up to 5 MB) go through server actions
  experimental: { serverActions: { bodySizeLimit: '6mb' } },

  // Empty turbopack config to silence Next.js 16 warning
  turbopack: {
    resolveAlias: {
      jose: path.relative(process.cwd(), joseWebCrypto),
      // Builds only: the server reads the texts from one place instead of bundling them per layer
      // (src/i18n/dictionaries.server.ts). `next dev` keeps the plain module, so edits show at once.
      ...(process.env.NODE_ENV === 'production'
        ? { '@/i18n/dictionaries': { browser: './src/i18n/dictionaries.ts', default: './src/i18n/dictionaries.server.ts' }, ...pageTexts }
        : {}),
    },
  },

  webpack: (config) => {
    config.resolve = config.resolve ?? {};
    config.resolve.alias = { ...(config.resolve.alias ?? {}), jose$: joseWebCrypto };
    return config;
  },

  // The admin site is never for search engines (wiki: AUN-SEO): every response says noindex,
  // and src/app/robots.txt disallows everything
  async headers() {
    return [{ source: '/:path*', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] }];
  },

  images: {
    // Each brand's image and sign-in hosts, from the tenant registry (one build serves every brand)
    remotePatterns: listTenants().flatMap((tenant) => [...brandHostSet(tenant.brand, "images", "auth")]).map((hostname) => ({
      protocol: "https" as const,
      hostname,
      port: "",
      pathname: "**",
    })),
  },
};

export default nextConfig;

import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();
