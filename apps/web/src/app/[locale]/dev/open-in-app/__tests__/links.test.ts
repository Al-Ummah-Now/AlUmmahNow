import { KINDS, linkTarget, testPageAllowed, type Kind } from '../links';

const HOST = 'videos.example.test';
const on = (path: string) => `https://${HOST}${path}`;

it.each<[Kind, string, object]>([
  ['video', on('/en/video/v_1-a'), { kind: 'video', id: 'v_1-a' }],
  ['video', ` ${on('/ar/video/v1/?t=83&list=p1#x')} `, { kind: 'video', id: 'v1' }],
  ['short', on('/en/shorts/s1'), { kind: 'short', id: 's1' }],
  ['live', on('/ar/live/l1'), { kind: 'live', id: 'l1' }],
  ['playlist', on('/en/playlist/p1'), { kind: 'playlist', id: 'p1' }],
  ['post', on('/en/post/x1'), { kind: 'post', id: 'x1' }],
  ['channel', on('/ar/@noor.channel'), { kind: 'channel', handle: 'noor.channel' }],
  ['channel', on('/en/%40noor'), { kind: 'channel', handle: 'noor' }],
])('a %s link: %s', (kind, link, target) => expect(linkTarget(kind, link, HOST)).toEqual(target));

it.each([
  '', 'v1', '/en/video/v1', `http://${HOST}/en/video/v1`, `https://${HOST}:8443/en/video/v1`, `https://a:b@${HOST}/en/video/v1`,
  'https://videos.qa.example.test/en/video/v1', `https://${HOST}.evil.test/en/video/v1`, `https://evil.test/${HOST}/en/video/v1`, 'javascript:alert(1)',
  on('/en/shorts/v1'), on('/fr/video/v1'), on('/en/video'), on('/en/video/'), on('/en/video/v1/edit'), on('/en/video/a%2Fb'), on('/en/video/a;package=x'), on(`/en/video/${'a'.repeat(129)}`),
])('not a video of the live site: %s', (link) => expect(linkTarget('video', link, HOST)).toBeNull());

it('takes a link for its own kind only', () => {
  for (const kind of KINDS) if (kind !== 'post') expect(linkTarget(kind, on('/en/post/x1'), HOST)).toBeNull();
  expect(linkTarget('channel', on('/en/channels/c1'), HOST)).toBeNull();
});

it('is on QA, previews and a developer’s machine only', () => {
  for (const environment of ['qa', 'preview', 'development']) expect(testPageAllowed(environment, 'any.example.test')).toBe(true);
  for (const environment of ['production', 'stage', 'staging', 'else']) expect(testPageAllowed(environment, 'localhost:3000')).toBe(false);
  // A Worker that does not say what it is
  expect(testPageAllowed(undefined, 'localhost:3000')).toBe(true);
  for (const host of [HOST, 'localhost.evil.test', null]) expect(testPageAllowed(undefined, host)).toBe(false);
});
