import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { brandHostSet, listTenants } from "@al-ummah/tenancy";
import { STUDIO_REDIRECTS } from "./src/lib/studio/redirects";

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

// webpack's cache does not always notice a change that is only in these files, so a build from an older cache ships the
// old code: patches/ (applied by pnpm) leave a package's version as it is, and "sideEffects" or "exports" in the
// package.json of our own packages decide what a page loads. Any change to them starts from an empty cache.
function cacheInputsHash(): string {
  const root = path.join(process.cwd(), "../..");
  const files = [
    ...readdirSync(path.join(root, "patches")).map((name) => `patches/${name}`),
    ...readdirSync(path.join(root, "packages")).map((name) => `packages/${name}/package.json`),
  ].filter((file) => existsSync(path.join(root, file)));
  const hash = createHash("sha256");
  for (const file of files.sort()) hash.update(file).update(readFileSync(path.join(root, file)));
  return hash.digest("hex");
}

/** @type {import('next').NextConfig} */

const nextConfig = {
    // Browser source maps: the release uploads them privately to R2 for the admin
    // Errors page and deletes them from the deployed assets (scripts/release/upload-sourcemaps.ts)
    productionBrowserSourceMaps: true,

    // CI supplies a unique ID per build, which OpenNext also uses for skew routing.
    deploymentId: process.env.NEXT_DEPLOYMENT_ID || process.env.GITHUB_SHA || process.env.RELEASE_SHA,

    // Build id sent with every client error report; source maps are stored under it
    env: {
        NEXT_PUBLIC_BUILD_COMMIT: process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev',
        NEXT_PUBLIC_BUILD_VERSION: process.env.AUN_BUILD_VERSION || process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev',
        NEXT_PUBLIC_RELEASE: (process.env.GITHUB_SHA || process.env.RELEASE_SHA || 'dev').slice(0, 12),
    },

    // Enable server-side source maps with webpack (more stable than Turbopack for Cloudflare Workers)
    webpack: (config: Record<string, unknown>, { isServer }: { isServer: boolean }) => {
        if (isServer) {
            config.devtool = "source-map";
        }
        const resolve = (config.resolve ?? {}) as { alias?: Record<string, string> };
        resolve.alias = {
            ...(resolve.alias ?? {}),
            jose$: joseWebCrypto,
            // Only the browser plays: the server's bundles get a stand-in instead of the whole player library
            ...(isServer ? { "video.js$": path.join(process.cwd(), "src/lib/video/video-js.server.ts") } : {}),
        };
        config.resolve = resolve;
        const cache = config.cache as { version?: string } | boolean | undefined;
        if (cache && typeof cache === "object") cache.version = `${cache.version ?? ""}|${cacheInputsHash()}`;
        return config;
    },

    // Empty turbopack config to silence Next.js 16 warning
    turbopack: {
        resolveAlias: { jose: path.relative(process.cwd(), joseWebCrypto) },
    },

    // Increase body size limit for file uploads (default is 1MB)
    // Server Actions have a 1MB limit by default - increase to 10MB for image uploads
    experimental: {
        serverActions: {
            bodySizeLimit: '10mb',
        },
    },

    // Creator pages that moved into Studio (301; src/lib/studio/redirects.ts)
    async redirects() {
        return STUDIO_REDIRECTS;
    },

    images: {
        // Serve images straight from the CDN (Cloudflare in front of Bunny,
        // cached at the edge). Optimization through /_next/image ran in the web
        // Worker (cold starts, uncached) and did not resize on Workers anyway.
        unoptimized: true,
        // Not consulted while images are unoptimized; kept for the day they are. Each brand's image and
        // sign-in hosts come from the tenant registry; the Bunny hosts are the platform's account.
        remotePatterns: [
          ...listTenants().flatMap((tenant) => [...brandHostSet(tenant.brand, "images", "auth")]).map((hostname) => ({
            protocol: "https" as const,
            hostname,
            port: "",
            pathname: "**",
          })),
          {
            protocol: "https",
            hostname: "al-ummah-now-images.b-cdn.net",
            port: "",
            pathname: "**",
          },
          {
            protocol: "https",
            hostname: "vz-215a1ffd-a5a.b-cdn.net",
            port: "",
            pathname: "**",
          },
          {
            // Bunny Stream library 498994: production uploads (api-videos lib/bunny/libraries.ts)
            protocol: "https",
            hostname: "vz-25839d05-80d.b-cdn.net",
            port: "",
            pathname: "**",
          },
          {
            protocol: "https",
            hostname: "iframe.mediadelivery.net",
            port: "",
            pathname: "**",
          },
        ],
      },
    transpilePackages: [
      'video.js',
      '@videojs/http-streaming',
      'videojs-contrib-quality-levels',
      'videojs-hls-quality-selector'
    ],
};

export default nextConfig;

import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();