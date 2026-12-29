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
- `await import('@al-ummah/shared-types')` bundles the whole package again. Import the subpath that has what you need,
  such as `@al-ummah/shared-types/error-reporting`.
