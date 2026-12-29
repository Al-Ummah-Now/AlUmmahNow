import { webcrypto } from 'node:crypto';
import { askUnfinished, isSameFile } from '../unfinished';
import { tryFileFingerprint } from '../fingerprint';
import type { UnfinishedUpload } from '../resume-store';

// jsdom has no Web Crypto
if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });

const upload: UnfinishedUpload = { videoId: 'v1', channelId: 'c1', savedAt: 0, name: 'talk.mp4', size: 4, lastModified: 1, uploadUrl: 'https://api.test/k.v1', savedBytes: 2 };
const head = (status: number, offset?: string) => jest.fn(async () => ({ ok: status < 300, status, headers: { get: () => offset ?? null } }) as unknown as Response);
const deps = (fetchImpl: jest.Mock, resume = jest.fn()) => ({ authorization: async () => 'Bearer t', resume, fetchImpl: fetchImpl as unknown as typeof fetch });

describe('askUnfinished', () => {
  it('takes the server\'s offset, also when it is lower than what was remembered', async () => {
    expect(await askUnfinished(upload, deps(head(200, '1')))).toEqual({ kind: 'waiting', savedBytes: 1 });
  });
  it('asks for the video when the address is no longer known', async () => {
    expect(await askUnfinished(upload, deps(head(404), jest.fn(async () => ({ kind: 'completed' }))))).toEqual({ kind: 'completed' });
    expect(await askUnfinished(upload, deps(head(404), jest.fn(async () => ({ kind: 'gone', message: '' }))))).toEqual({ kind: 'deleted' });
    expect(await askUnfinished(upload, deps(head(410), jest.fn(async () => ({ kind: 'grant', tusSessionId: 's' }))))).toEqual({ kind: 'waiting', savedBytes: 2 });
  });
  it('no internet or a server error says nothing about the upload', async () => {
    expect(await askUnfinished(upload, deps(jest.fn(async () => { throw new TypeError('offline'); })))).toEqual({ kind: 'unknown' });
    expect(await askUnfinished(upload, deps(head(503)))).toEqual({ kind: 'unknown' });
  });
});

describe('isSameFile', () => {
  const file = (text: string, name = 'talk.mp4', lastModified = 1) => new File([text], name, { lastModified });
  it('knows the file by its content, whatever its name', async () => {
    const hash = (await tryFileFingerprint(file('abcd')))?.hash;
    expect(hash).toBeTruthy();
    expect(await isSameFile(file('abcd', 'renamed.mp4', 9), { ...upload, hash })).toBe(true);
    expect(await isSameFile(file('abcx'), { ...upload, hash })).toBe(false);
    expect(await isSameFile(file('abcde'), { ...upload, hash })).toBe(false);
  });
  it('without a hash the size and name vouch for it, also of a copy with another date', async () => {
    expect(await isSameFile(file('abcd'), upload)).toBe(true);
    expect(await isSameFile(file('abcd', 'talk.mp4', 9), upload)).toBe(true);
    expect(await isSameFile(file('abcd', 'other.mp4'), upload)).toBe(false);
  });
});
