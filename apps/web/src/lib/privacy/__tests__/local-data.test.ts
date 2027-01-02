/**
 * Story 1.3 AC 1, 2, 5: on-device watch progress is encrypted, minimised and
 * retained for a bounded time; device data can be erased.
 */
import { installWebCrypto, MemoryKeyStore } from '@/test/webcrypto';
import { setKeyStore } from '@/lib/crypto';
import { ENCRYPTED_KEY_PREFIX } from '@/lib/storage/EncryptedStorage';
import {
  WatchHistoryService,
  applyLocalProgressRetention,
  LOCAL_PROGRESS_MAX_ENTRIES,
  LOCAL_PROGRESS_RETENTION_MS,
  type WatchProgress,
} from '@/services/api/watch-history';
import { clearLocalPersonalData, enforceLocalRetention, LOCAL_DATA_INVENTORY } from '../local-data';
import { NOT_INTERESTED_STORAGE_KEY, readDeviceList, writeDeviceList } from '@/lib/not-interested/device';
import { HIDDEN_ADS_KEY, hideAd, readHiddenAds } from '@/lib/ads/hidden';
import { ConsentManager } from '@/lib/consent/ConsentManager';

jest.mock('@/lib/auth/client-token', () => ({ getClientAuthHeaders: async () => ({}) }));

const progress = (videoId: string, ageMs = 0): WatchProgress => ({
  videoId,
  userId: 'user-123',
  currentTime: 10,
  duration: 100,
  completed: false,
  timestamp: new Date(Date.now() - ageMs).toISOString(),
});

describe('on-device watch progress', () => {
  beforeAll(() => installWebCrypto());

  beforeEach(() => {
    localStorage.clear();
    setKeyStore(new MemoryKeyStore());
  });

  it('is stored encrypted, without the user id, and read back', async () => {
    await WatchHistoryService.saveLocal(progress('vid-abc'));
    expect(localStorage.getItem('watchProgress')).toBeNull();
    const raw = localStorage.getItem(`${ENCRYPTED_KEY_PREFIX}watchProgress`)!;
    expect(raw).not.toContain('vid-abc');
    const loaded = await WatchHistoryService.getLocal('vid-abc');
    expect(loaded).toMatchObject({ videoId: 'vid-abc', currentTime: 10 });
    expect(loaded).not.toHaveProperty('userId');
  });

  it('migrates legacy plaintext progress into encrypted storage', async () => {
    localStorage.setItem('watchProgress', JSON.stringify({ old: progress('old') }));
    await expect(WatchHistoryService.getLocal('old')).resolves.toMatchObject({ videoId: 'old' });
    expect(localStorage.getItem('watchProgress')).toBeNull();
    expect(localStorage.getItem(`${ENCRYPTED_KEY_PREFIX}watchProgress`)).not.toBeNull();
  });

  // #1696: React Strict Mode runs the player's load effect twice at once. The first read took the
  // legacy entry off the device and the second, finding neither it nor the not-yet-written
  // encrypted copy, answered null, so the saved position was never resumed.
  it('two reads at once during the legacy migration both get the migrated progress', async () => {
    localStorage.setItem('watchProgress', JSON.stringify({ old: progress('old') }));
    const [first, second] = await Promise.all([
      WatchHistoryService.getLocal('old'),
      WatchHistoryService.getLocal('old'),
    ]);
    expect(first).toMatchObject({ videoId: 'old', currentTime: 10 });
    expect(second).toMatchObject({ videoId: 'old', currentTime: 10 });
    expect(localStorage.getItem('watchProgress')).toBeNull();
    await expect(WatchHistoryService.getLocal('old')).resolves.toMatchObject({ videoId: 'old' });
  });

  it('a save and a clear at once both apply: neither overwrites the other with a stale copy', async () => {
    await WatchHistoryService.saveLocal(progress('a'));
    await Promise.all([
      WatchHistoryService.saveLocal(progress('b')),
      WatchHistoryService.clearProgress('a'),
    ]);
    await expect(WatchHistoryService.getLocal('a')).resolves.toBeNull();
    await expect(WatchHistoryService.getLocal('b')).resolves.toMatchObject({ videoId: 'b' });
  });

  it('clearLocal also clears what a save already under way writes', async () => {
    const save = WatchHistoryService.saveLocal(progress('late'));
    WatchHistoryService.clearLocal();
    await save;
    await expect(WatchHistoryService.getLocal('late')).resolves.toBeNull();
    expect(localStorage.getItem(`${ENCRYPTED_KEY_PREFIX}watchProgress`)).toBeNull();
  });

  it('a sync removes what it sent and keeps an entry saved again on the device meanwhile', async () => {
    await WatchHistoryService.saveLocal(progress('sent'));
    await WatchHistoryService.saveLocal(progress('again', 5000));
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      // While the API call is in flight the viewer watches 'again' a bit more on this device
      await WatchHistoryService.saveLocal({ ...progress('again'), currentTime: 30 });
      return { ok: true, status: 200, json: async () => ({}) };
    }) as unknown as typeof fetch;
    try {
      await expect(WatchHistoryService.syncLocalToAPI('token')).resolves.toEqual({ synced: 2, failed: 0 });
    } finally {
      global.fetch = originalFetch;
    }
    await expect(WatchHistoryService.getLocal('sent')).resolves.toBeNull();
    await expect(WatchHistoryService.getLocal('again')).resolves.toMatchObject({ currentTime: 30 });
  });

  it('keeps the legacy entry on the device until the encrypted copy is written', async () => {
    localStorage.setItem('watchProgress', JSON.stringify({ old: progress('old') }));
    const read = WatchHistoryService.getLocal('old');
    // The migration is under way (encryption is asynchronous): the plaintext is still there
    expect(localStorage.getItem('watchProgress')).not.toBeNull();
    await expect(read).resolves.toMatchObject({ videoId: 'old' });
    expect(localStorage.getItem('watchProgress')).toBeNull();
  });

  it('applies retention: drops expired entries and caps the count', () => {
    const stored: Record<string, WatchProgress> = {
      fresh: progress('fresh'),
      expired: progress('expired', LOCAL_PROGRESS_RETENTION_MS + 1000),
    };
    for (let i = 0; i < LOCAL_PROGRESS_MAX_ENTRIES + 5; i++) stored[`v${i}`] = progress(`v${i}`, i * 1000);
    const pruned = applyLocalProgressRetention(stored);
    expect(pruned.expired).toBeUndefined();
    expect(Object.keys(pruned)).toHaveLength(LOCAL_PROGRESS_MAX_ENTRIES);
    expect(pruned.fresh).toBeDefined();
  });

  it('clearLocal removes it', async () => {
    await WatchHistoryService.saveLocal(progress('a'));
    WatchHistoryService.clearLocal();
    await expect(WatchHistoryService.getLocal('a')).resolves.toBeNull();
  });
});

describe('local data retention and erasure', () => {
  beforeAll(() => installWebCrypto());

  beforeEach(() => {
    localStorage.clear();
    setKeyStore(new MemoryKeyStore());
    document.cookie = 'aun_consent=; Max-Age=0; Path=/';
    ConsentManager.resetCache();
  });

  it('documents every key with purpose, retention and classification', () => {
    for (const entry of LOCAL_DATA_INVENTORY) {
      expect(entry.purpose).toBeTruthy();
      expect(entry.retention).toBeTruthy();
    }
    expect(LOCAL_DATA_INVENTORY.find(e => e.key === 'aun.enc.watchProgress')?.encrypted).toBe(true);
  });

  it('removes legacy tracking data, unconsented experiment data and stale view markers', () => {
    const now = Date.now();
    localStorage.setItem('pendingVideoAnalytics', '[{"videoId":"x"}]');
    localStorage.setItem('al-ummah-ab-assignments', '{}');
    localStorage.setItem('video_views_tracked', JSON.stringify({ old: now - 60 * 60 * 1000, recent: now - 1000 }));
    const removed = enforceLocalRetention(now);
    expect(removed).toBe(3);
    expect(localStorage.getItem('pendingVideoAnalytics')).toBeNull();
    expect(localStorage.getItem('al-ummah-ab-assignments')).toBeNull();
    expect(JSON.parse(localStorage.getItem('video_views_tracked')!)).toEqual({ recent: now - 1000 });
  });

  it('keeps experiment assignments when consent was given', () => {
    ConsentManager.acceptAll();
    localStorage.setItem('al-ummah-ab-assignments', '{}');
    enforceLocalRetention();
    expect(localStorage.getItem('al-ummah-ab-assignments')).toBe('{}');
  });

  it('clearLocalPersonalData erases personal data but keeps preferences', async () => {
    await WatchHistoryService.saveLocal(progress('a'));
    localStorage.setItem('al-ummah-active-channel:user-1', '{}');
    localStorage.setItem('video_views_tracked', '{}');
    localStorage.setItem('darkmode', 'true');
    localStorage.setItem('preferred-language', 'ar');
    await clearLocalPersonalData();
    expect(localStorage.getItem(`${ENCRYPTED_KEY_PREFIX}watchProgress`)).toBeNull();
    expect(localStorage.getItem('al-ummah-active-channel:user-1')).toBeNull();
    expect(localStorage.getItem('video_views_tracked')).toBeNull();
    expect(localStorage.getItem('darkmode')).toBe('true');
    expect(localStorage.getItem('preferred-language')).toBe('ar');
    await clearLocalPersonalData({ includePreferences: true });
    expect(localStorage.getItem('darkmode')).toBeNull();
  });
});

describe('the Not interested list of a signed-out device (Epic 29.11)', () => {
  it('is in the inventory and is erased with its cookie, so it does not come back', async () => {
    writeDeviceList(['0f8fad5b-d9cb-469f-a165-70867728950e']);
    expect(document.cookie).toContain('aun_ni=');
    expect(LOCAL_DATA_INVENTORY.some((e) => e.key === NOT_INTERESTED_STORAGE_KEY && e.classification === 'personal')).toBe(true);
    await clearLocalPersonalData();
    expect(document.cookie).not.toContain('aun_ni=');
    expect(readDeviceList()).toEqual([]);
  });
});

describe('the ads hidden on this device', () => {
  it('are in the inventory, and erased also from what the open page remembers', async () => {
    hideAd(`adc_${'1'.repeat(32)}`);
    expect(readHiddenAds()).toHaveLength(1);
    expect(LOCAL_DATA_INVENTORY.some((e) => e.key === HIDDEN_ADS_KEY && e.classification === 'personal')).toBe(true);
    await clearLocalPersonalData();
    expect(localStorage.getItem(HIDDEN_ADS_KEY)).toBeNull();
    expect(readHiddenAds()).toEqual([]);
  });
});
