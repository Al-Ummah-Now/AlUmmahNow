'use client';

import { PAGE_BRAND_GLOBAL, type Brand } from '@al-ummah/tenancy';
import type { RuntimeConfig } from '@/lib/runtime-config';

/**
 * Backstop for the runtime-config <script> in the root layout. When a route
 * calls notFound(), Next sends a bare error shell and builds the document in
 * the browser, where an inline script never runs (#297). Rendered ahead of the
 * providers, so the config is set before any of their effects. The same for the
 * page's brand, given only for a tenant other than Al Ummah Now.
 */
export function RuntimeConfigBootstrap({ config, brand }: { config: RuntimeConfig; brand?: Brand }): null {
  if (typeof window !== 'undefined' && !window.__RUNTIME_CONFIG__) {
    window.__RUNTIME_CONFIG__ = config;
  }
  const g = globalThis as { [PAGE_BRAND_GLOBAL]?: Brand };
  if (brand && typeof window !== 'undefined' && !g[PAGE_BRAND_GLOBAL]) g[PAGE_BRAND_GLOBAL] = brand;
  return null;
}
