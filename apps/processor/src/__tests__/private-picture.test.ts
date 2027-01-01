/** The review of an uploaded picture whose clear file went to the private bucket before the review looked at it. */
import { privatePicture } from '../review/private-picture';

const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function setup(row: { clearRev: string; ext: string } | null) {
  const asked: string[] = [];
  const env = {
    SEARCH_DB: { prepare: () => ({ bind: (path: string) => ({ first: async () => (asked.push(path), row) }) }) },
    REVIEW_MEDIA: { get: async (key: string) => (key === 'priv/pictures/rev1/clear.png' ? { arrayBuffer: async () => bytes.buffer.slice(0) } : null) },
  };
  return { asked, read: (url: string) => privatePicture(env, url) };
}

it('reads the clear file, by the path of any form of the address', async () => {
  const t = setup({ clearRev: 'rev1', ext: 'png' });
  const picture = await t.read('https://images.alummahnow.net/community-posts/ch/a%20b.png?width=100');
  expect(t.asked).toEqual(['/community-posts/ch/a b.png']);
  expect(picture).toMatchObject({ image: { contentType: 'image/png' }, bytes });
});

it('has none when no clear file is private, or the address is none', async () => {
  expect(await setup(null).read('https://images.alummahnow.net/a.png')).toBeNull();
  expect(await setup({ clearRev: 'rev1', ext: 'png' }).read('not an address')).toBeNull();
});

it('finds the row of an older address with two slashes, and none by a second way to write one', async () => {
  const t = setup({ clearRev: 'rev1', ext: 'png' });
  for (const path of ['//old.png', '/50% off.png']) expect(await t.read(`https://images.alummahnow.net${path}`)).not.toBeNull();
  expect(t.asked).toEqual(['/old.png', '/50%%20off.png']);
  expect(await t.read('https://images.alummahnow.net/x/%2e%2e%2fa.png')).toBeNull();
});
