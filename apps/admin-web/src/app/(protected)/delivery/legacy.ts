type Params = Record<string, string | string[] | undefined>;

/**
 * Where an old one-page Delivery link goes now (the page was one long page until 2026-11-30): `?video=` (the Errors
 * page and the needs-action items link there) is Troubleshooting, `?status=` is Jobs. Null: it stays on Overview.
 */
export function legacyDeliveryTarget(params: Params): string | null {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const video = one(params.video);
  if (video) return `/delivery/troubleshooting?${new URLSearchParams({ video })}`;
  const status = one(params.status);
  if (status) return `/delivery/jobs?${new URLSearchParams({ status })}`;
  return null;
}
