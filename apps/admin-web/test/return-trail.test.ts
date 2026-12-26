/** Links back to a list: which remembered address they take, and that it can only be that list's own. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { JSDOM } from 'jsdom';
import { RETURN_TRAIL_KEY, rememberAddress, returnAddress, returnTo, withAddress } from '../src/lib/list/return-trail';

const SRC = join(__dirname, '..', 'src');
const LIST = '/moderation/review';

describe('the address a list goes back to', () => {
  it('is the newest one of that list, whole', () => {
    const trail = [`${LIST}/r1`, '/videos/v1', `${LIST}?tab=passed&sort=newest&pageSize=25&cursor=abc`, `${LIST}?tab=history`];
    assert.equal(returnAddress(LIST, trail), `${LIST}?tab=passed&sort=newest&pageSize=25&cursor=abc`);
  });

  it('is the list itself when it was not shown', () => {
    assert.equal(returnAddress(LIST, []), LIST);
    assert.equal(returnAddress(LIST, [`${LIST}/kids?page=2`, `${LIST}/r1`]), LIST);
  });

  it('keeps to the part of a page the link names', () => {
    const subscriptions = '/payments?tab=subscriptions';
    assert.equal(returnAddress(subscriptions, ['/payments?tab=prices', '/payments?tab=subscriptions&filter=past_due']), '/payments?tab=subscriptions&filter=past_due');
    assert.equal(returnAddress('/jobs?kind=suggest', ['/jobs?state=failed'], { defaults: { kind: 'suggest' } }), '/jobs?state=failed');
    assert.equal(returnAddress('/jobs?kind=extract', ['/jobs?state=failed'], { defaults: { kind: 'suggest' } }), '/jobs?kind=extract');
    assert.equal(returnAddress('/newsletter', ['/newsletter?issue=n1', '/newsletter?page=3'], { without: ['issue'] }), '/newsletter?page=3');
  });

  it('never leads to another site', () => {
    const bad = ['//evil.example/moderation/review', '/\\evil.example/moderation/review', 'https://evil.example/moderation/review', 'javascript:alert(1)', 'moderation/review?x=1', '', '/%', 'https://admin.invalid/moderation/review?x=1'];
    assert.equal(returnAddress(LIST, bad), LIST);
    assert.equal(returnAddress(LIST, ['/x/../moderation/review?tab=passed#//evil.example']), `${LIST}?tab=passed`);
  });

  it('is remembered once, and not without end', () => {
    assert.deepEqual(withAddress(['/a', '/b'], '/b'), ['/b', '/a']);
    assert.equal(withAddress(Array.from({ length: 80 }, (_, i) => `/p${i}`), '/new').length, 50);
  });
});

describe('the trail of a browser tab', () => {
  let dom: JSDOM;
  const open = (referrer?: string) => {
    dom = new JSDOM('', { url: 'https://admin.example.org/moderation/review/r1', referrer });
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  };
  beforeEach(() => open());
  afterEach(() => dom.window.close());

  it('gives the list back as it was left', () => {
    rememberAddress(`${LIST}?tab=passed`);
    rememberAddress(`${LIST}/r1`);
    assert.equal(returnTo(LIST), `${LIST}?tab=passed`);
  });

  it('starts with the page a new tab was opened from, of this site only', () => {
    open(`https://admin.example.org${LIST}?tab=history&page=2`);
    assert.equal(returnTo(LIST), `${LIST}?tab=history&page=2`);
    open(`https://evil.example${LIST}?tab=history`);
    assert.equal(returnTo(LIST), LIST);
  });

  it('that is unreadable is an empty one', () => {
    for (const stored of ['{', '{}', '[1,null]']) {
      dom.window.sessionStorage.setItem(RETURN_TRAIL_KEY, stored);
      assert.equal(returnTo('/audit'), '/audit');
    }
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.tsx$/.test(name) ? [path] : [];
  });
}

it('every link with a back arrow or a back label goes through the trail', () => {
  const offenders = sources(join(SRC, 'app')).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/<Link\b(?:[^>]|=>)*>[\s\S]*?<\/Link>/g)].filter((m) => /&larr;|←|\bt\('[\w.]*\.(?:back|backTo\w+)'/.test(m[0])).map((m) => `${relative(SRC, file)}: ${m[0].slice(0, 80)}`),
  );
  assert.deepEqual(offenders, []);
});
