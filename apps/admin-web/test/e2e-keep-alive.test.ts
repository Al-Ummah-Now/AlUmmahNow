/**
 * e2e/support/keep-alive.ts reaches the sockets Playwright's API requests really use.
 *
 * workerd closes an idle keep-alive connection after 5 s, and the suite polls every 5 s, so a
 * request sent on a pooled socket just as workerd closes it fails with `socket hang up
 * (ECONNRESET)` (THEME-01's poll of the site's first HTML, #2583; 34-video-duplicates). The
 * helper gives Node's http agents a 1 s idle limit, which works only while Playwright's
 * APIRequestContext pools its sockets in a Node `http.Agent` in this process. A Playwright upgrade
 * that changes that would bring the race back silently; this fails instead.
 */
import '../e2e/support/keep-alive';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { request } from '@playwright/test';

describe('e2e keep-alive', () => {
  let server: http.Server;
  let url: string;
  const closed: number[] = [];

  before(async () => {
    server = http.createServer((_req, res) => res.end('<html data-theme="nahas"></html>'));
    // The server keeps an idle connection for 30 s, so only the client can close it within the test
    server.keepAliveTimeout = 30_000;
    server.on('connection', (socket) => socket.on('close', () => closed.push(Date.now())));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/en`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('closes an idle Playwright API request socket well before workerd does (5 s)', async () => {
    const context = await request.newContext();
    try {
      assert.match(await (await context.get(url)).text(), /data-theme="nahas"/);
      const answered = Date.now();
      // The stock agent would hold the socket open past workerd's 5 s, the patched one 1 s
      for (let waited = 0; closed.length === 0 && waited < 4000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(closed.length, 1, 'the idle pooled socket is still open after 4 s');
      assert.ok(closed[0] - answered < 3000, `closed after ${closed[0] - answered} ms`);
      // The next request opens a new connection and is answered
      assert.match(await (await context.get(url)).text(), /data-theme="nahas"/);
    } finally {
      await context.dispose();
    }
  });
});
