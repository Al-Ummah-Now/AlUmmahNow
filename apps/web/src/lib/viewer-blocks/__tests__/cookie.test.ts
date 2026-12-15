/**
 * The signed-out list the server renders from (lib/viewer-blocks/cookie.ts): ids only, UUIDs packed, the
 * newest MAX_GUEST_BLOCKS, and anything malformed dropped.
 */
import { MAX_GUEST_BLOCKS, blocksCookie, decodeGuestBlocks, encodeGuestBlocks } from '../cookie';

const uuid = '0f8e4c2a-91b3-4d7e-a5c6-1234567890ab';

describe('guest blocks cookie', () => {
  it('round-trips channels and people, packing UUIDs to 22 characters', () => {
    const entries = [
      { kind: 'channel' as const, id: uuid },
      { kind: 'user' as const, id: 'usr_01HXYZ' },
      { kind: 'channel' as const, id: 'ch-a' },
    ];
    const value = encodeGuestBlocks(entries);
    expect(value.split('.')[0]).toHaveLength(23);
    expect(value).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(decodeGuestBlocks(value)).toEqual(entries);
  });

  it('keeps the newest MAX_GUEST_BLOCKS, under the size a cookie allows', () => {
    const many = Array.from({ length: MAX_GUEST_BLOCKS + 10 }, (_, i) => ({ kind: 'channel' as const, id: uuid.replace(/ab$/, String(i).padStart(2, '0').slice(-2)) }));
    const value = encodeGuestBlocks(many);
    expect(value.split('.')).toHaveLength(MAX_GUEST_BLOCKS);
    expect(value.length).toBeLessThan(1300);
  });

  it('reads garbage as nothing, and drops repeats', () => {
    expect(decodeGuestBlocks(undefined)).toEqual([]);
    expect(decodeGuestBlocks('x1.c.Cshort.c<script>.cok.cok')).toEqual([{ kind: 'channel', id: 'ok' }]);
  });

  it('writes for a year on the whole site, and clears with an empty list', () => {
    expect(blocksCookie('aun_vb', 'cch-a')).toMatch(/^aun_vb=cch-a; Path=\/; Max-Age=31536000; SameSite=Lax/);
    expect(blocksCookie('aun_vb', '')).toMatch(/^aun_vb=; Path=\/; Max-Age=0/);
  });
});
