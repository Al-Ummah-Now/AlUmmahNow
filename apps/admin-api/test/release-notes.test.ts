import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReleaseFeed, releasePulls } from '../src/lib/release-notes-source';

test('reads release feed entries and limits pull links to the release repository', () => {
  const release = parseReleaseFeed('AlUmmahNowTools', `<feed><entry><id>tag:github.com,2008:Repository/12/v1.2.3</id>
    <updated>2026-12-12T12:00:00Z</updated><content type="html">&lt;p&gt;Fixed a failure &amp;amp; a retry.&lt;/p&gt;
    &lt;a href="https://github.com/Al-Ummah-Now/AlUmmahNowTools/pull/12"&gt;Fix retry&lt;/a&gt;</content></entry></feed>`)[0];
  assert.equal(release.tag, 'v1.2.3');
  assert.match(release.body, /Fixed a failure & a retry/);
  assert.deepEqual(releasePulls(release.repo, release.body).map(({ pr }) => pr), [12]);
  assert.deepEqual(parseReleaseFeed('AlUmmahNowTools', '<feed></feed>'), []);
});
