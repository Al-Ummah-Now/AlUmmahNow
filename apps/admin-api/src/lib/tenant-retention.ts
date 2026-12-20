/**
 * Retention as a brand has it: its own restore window, and the platform's window for error records
 * (wiki AUN-TENANTS 3.6). Both are in `ops/retention.json`; for Al Ummah Now it is one document.
 */
import { loadRetention, readRetentionStrict, type RetentionBucket, type RetentionDoc, type RetentionView } from '@al-ummah/shared-types';
import { platformStore } from '@al-ummah/tenancy/worker';

const buckets = (env: unknown): [RetentionBucket | undefined, RetentionBucket | undefined] => {
  const e = env as { global_settings?: RetentionBucket };
  return [e.global_settings, platformStore(e, 'global_settings')];
};

export function loadTenantRetention(env: unknown, now = Date.now(), fresh = false): Promise<RetentionView> {
  const [own, platform] = buckets(env);
  return loadRetention(own, now, fresh, platform);
}

export function readTenantRetention(env: unknown, now = Date.now()): Promise<RetentionDoc | null> {
  const [own, platform] = buckets(env);
  return readRetentionStrict(own, now, platform);
}
