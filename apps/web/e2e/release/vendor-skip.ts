import { test } from '@playwright/test';
import { describeVendorNote, formatVendorNote, VENDOR_DEGRADED, type VendorNote } from './vendor-rules';

/**
 * Annotates the running test `vendor-degraded` (vendor-rules.ts) and skips the rest of it: the
 * release reporter lists it under "Vendor degraded (not blocking)" and the gate does not block.
 * Own module (no web-session import): provider-retry.ts, which web-session imports, uses it too.
 */
export function skipVendorDegraded(note: VendorNote): never {
  test.info().annotations.push({ type: VENDOR_DEGRADED, description: formatVendorNote(note) });
  test.skip(true, `vendor degraded, not blocking: ${describeVendorNote(note)} (https://github.com/Al-Ummah-Now/AlUmmahNow/issues/929)`);
  throw new Error('unreachable');
}
