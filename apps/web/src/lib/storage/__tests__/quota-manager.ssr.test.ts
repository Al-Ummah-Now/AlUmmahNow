/**
 * @jest-environment node
 */
import { LocalStorageQuotaManager } from '../quota-manager';

describe('LocalStorageQuotaManager - SSR compatibility', () => {
  it('should handle missing window gracefully', () => {
    expect(typeof window).toBe('undefined');
    const quotaManager = LocalStorageQuotaManager.getInstance();
    const quotaInfo = quotaManager.checkQuota();

    expect(quotaInfo.available).toBe(false);
    expect(quotaInfo.totalSize).toBe(0);
    expect(quotaInfo.itemCount).toBe(0);
  });
});
