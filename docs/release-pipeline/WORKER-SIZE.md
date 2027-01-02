# Worker size

Cloudflare refuses a Worker whose source maps are over 60 MiB together, or that is over 10 MB gzipped. We keep
`upload_source_maps` on, because the Errors page and the logs need readable stacks.

`scripts/ci/check-worker-size.ts` runs in `build-web` and `build-admin-web` on every pull request, right after the build. It
does a wrangler dry run with the app's own config, prints both sizes and fails at 55 MiB of maps or 9.5 MB gzipped. On a
failure it lists the largest parts of the bundle. Its map total is a little higher than the one Cloudflare reports
(66.9 against 63.1 MiB for the same build), so it stops earlier, never later.

What usually makes a Worker grow is the same module bundled several times: Next builds the server in layers (server
components, their client components, route handlers), and each layer and group of routes can get its own copy. Arabic text
counts nearly double, because the bundler writes each letter as `\uXXXX`.

- The admin's texts are in the Worker once: `apps/admin-web/src/i18n/dictionaries.server.ts`. Import them only as
  `@/i18n/dictionaries`, and read them inside a function, never while a module loads.
- A browser loads the admin's texts in both languages with every page, so a new page's texts make every other page heavier. Texts that only
  one page uses are left out of the browser's files, and that page hands them over in its own language:
  `apps/admin-web/src/i18n/PageTexts.tsx`. Give a new section of some size its own files there.
- The website's texts are in the server code of a page once, for its client components. A server component that reads
  `getTranslations` adds all of them again for its page (635 KB), and one in the root or locale layout adds them to every page:
  layouts take a single text from where it is. `@/lib/i18n/utils` has no texts, and `getTranslations` stays out of it.
- `await import('@al-ummah/shared-types')` bundles the whole package again. Import the subpath that has what you need,
  such as `@al-ummah/shared-types/error-reporting`.

## The API's start

A visitor waits while a new instance of the API starts, so `api-videos` has a lower limit of its own, 3.3 MB gzipped
(`START_LIMITS`), and none of our modules may be wrapped in functions by an `import()`. The job `validate-api` runs the same
script. Why: "The start of an instance" in `docs/operations/page-speed.md`.

## Page sizes

`scripts/ci/check-page-size.ts` runs right after it, also on every pull request. For each page it adds up the JavaScript a
browser loads (gzipped) and the server code that is read before a cold server can answer. The home, video, embed and
admin videos pages have their own limits, every other page shares one. A page over its limit fails the pull request, and the
message says what to do.

The same code gives the same sizes, as long as the build doesn't reuse outdated parts of an older one. CI starts from the
build cache of an earlier run, and webpack missed a change that was only in a `package.json`: the server code came out
425 KB larger than from an empty cache. So `apps/web/next.config.ts` starts from an empty cache when `patches/` or a
`packages/*/package.json` changes, and the cache keys in the workflows include those `package.json` files. If a size still
differs between CI and your computer, compare with a build without `.next/cache` first.

What keeps pages light is `sideEffects` in `packages/shared-types/package.json`: it tells the bundler that it may leave out
every module of the package a page doesn't use, except the ones listed. A module that does something for others just by
being loaded (registers something, sets a global, configures a library) must be on that list, or it can silently disappear
from a page. `packages/shared-types/test/side-effects.test.ts` reads every module and fails when the list is wrong.
