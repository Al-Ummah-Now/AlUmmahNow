/**
 * The file -> video map that lets a reload or crash resume the same video.
 */
import { REMEMBERED_UPLOAD_TTL_MS, SENDING_FRESH_MS, findRememberedUpload, forgetUpload, rememberUpload, unfinishedUploads, updateRemembered } from '../resume-store';

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

const file = { name: 'talk.mp4', size: 1234, lastModified: 42 };

describe('resume store', () => {
  it('remembers which video a file goes into, per channel', () => {
    const s = memoryStorage();
    rememberUpload(file, 'ch1', 'v1', 1000, s);
    expect(findRememberedUpload(file, 'ch1', 2000, s)).toMatchObject({ videoId: 'v1', channelId: 'ch1', savedAt: 1000 });
    expect(findRememberedUpload(file, 'ch2', 2000, s)).toBeNull();
    expect(findRememberedUpload({ ...file, size: 1 }, 'ch1', 2000, s)).toBeNull();
  });

  it('forgets on success/cancel and after 14 days', () => {
    const s = memoryStorage();
    expect(REMEMBERED_UPLOAD_TTL_MS).toBe(14 * 24 * 3600 * 1000);
    rememberUpload(file, 'ch1', 'v1', 0, s);
    expect(findRememberedUpload(file, 'ch1', REMEMBERED_UPLOAD_TTL_MS + 1, s)).toBeNull();
    rememberUpload(file, 'ch1', 'v2', 10, s);
    forgetUpload(file, 'ch1', 20, s);
    expect(findRememberedUpload(file, 'ch1', 30, s)).toBeNull();
  });

  it('lists what is unfinished, until it finishes or another tab is sending it', () => {
    const s = memoryStorage();
    rememberUpload(file, 'ch1', 'v1', 1000, s, { hash: 'h', title: 'A talk' });
    updateRemembered(file, 'ch1', { savedBytes: 500, uploadUrl: 'https://api.test/k.v1' }, 5000, s);
    expect(unfinishedUploads('ch1', 6000, s)).toEqual([
      { videoId: 'v1', channelId: 'ch1', savedAt: 5000, ...file, hash: 'h', title: 'A talk', savedBytes: 500, uploadUrl: 'https://api.test/k.v1' },
    ]);
    expect(unfinishedUploads('ch2', 6000, s)).toEqual([]);

    updateRemembered(file, 'ch1', { sendingAt: 10_000 }, 10_000, s);
    expect(unfinishedUploads('ch1', 11_000, s)).toEqual([]);
    expect(unfinishedUploads('ch1', 10_000 + SENDING_FRESH_MS, s)).toHaveLength(1);

    updateRemembered(file, 'ch1', { finished: true }, 20_000, s);
    expect(unfinishedUploads('ch1', 10_000_000, s)).toEqual([]);
    // Picking it again still says "Already uploaded"
    expect(findRememberedUpload(file, 'ch1', 10_000_000, s)).toMatchObject({ videoId: 'v1', finished: true });
  });

  it('new bytes move the 14 days; asking again without new bytes does not', () => {
    const s = memoryStorage();
    rememberUpload(file, 'ch1', 'v1', 0, s);
    updateRemembered(file, 'ch1', { savedBytes: 10 }, 1000, s);
    updateRemembered(file, 'ch1', { savedBytes: 10, finishBy: '2027-01-11' }, 9000, s);
    expect(findRememberedUpload(file, 'ch1', 9000, s)).toMatchObject({ savedAt: 1000, finishBy: '2027-01-11' });
  });

  it('does not bring back an upload that was cancelled, and a new video starts clean', () => {
    const s = memoryStorage();
    updateRemembered(file, 'ch1', { savedBytes: 10 }, 1000, s);
    expect(findRememberedUpload(file, 'ch1', 1000, s)).toBeNull();
    rememberUpload(file, 'ch1', 'v1', 0, s, { savedBytes: 900, finished: true });
    rememberUpload(file, 'ch1', 'v2', 10, s);
    expect(findRememberedUpload(file, 'ch1', 20, s)).toEqual({ videoId: 'v2', channelId: 'ch1', savedAt: 10, ...file });
  });

  it('survives broken or blocked storage', () => {
    const broken = { getItem: () => '{not json', setItem: () => { throw new Error('quota'); } };
    expect(findRememberedUpload(file, 'ch1', 0, broken)).toBeNull();
    expect(() => rememberUpload(file, 'ch1', 'v1', 0, broken)).not.toThrow();
    expect(() => rememberUpload(file, 'ch1', 'v1', 0, null)).not.toThrow();
  });
});
