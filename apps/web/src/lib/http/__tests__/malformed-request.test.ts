/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  decodeRequestPathname,
  hasMultipartBoundary,
  isProbePath,
  MAX_NON_ACTION_MULTIPART_BYTES,
  rejectMalformedRequest,
} from '../malformed-request';

const ORIGIN = 'https://videos.alummahnow.net';
const MALFORMED_MULTIPART_MISSING_NAME = [
  '------probe',
  'Content-Disposition: form-data; filename="shell.php"',
  'Content-Type: application/octet-stream',
  '',
  '<?php echo 1; ?>',
  '------probe--',
  '',
].join('\r\n');

const VALID_MULTIPART_ACTION = [
  '------valid',
  'Content-Disposition: form-data; name="$ACTION_ID_abc123"',
  '',
  '',
  '------valid--',
  '',
].join('\r\n');

describe('malformed-request worker guard', () => {
  describe('invalid URI percent-encoding and NUL bytes', () => {
    it.each([
      '/..%c0%af..%c0%af..%c0%af..%c0%af..%c0%af..%c0%af.env',
      '/%C0%AF',
      '/en/%E0%A4%A',
      '/%',
      '/%2',
      '/%zz',
      '/en/video/%ff',
      '/en/video/%00',
    ])('rejects %s with 400 Bad Request', async (path) => {
      expect(decodeRequestPathname(path)).toBeNull();
      const res = await rejectMalformedRequest(new Request(`${ORIGIN}${path}`));
      expect(res?.status).toBe(400);
      expect(res?.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(res?.headers.get('cache-control')).toBe('no-store');
      expect(await res?.text()).toBe('Bad Request');
    });

    it('returns an empty body for HEAD requests with invalid URIs', async () => {
      const res = await rejectMalformedRequest(new Request(`${ORIGIN}/..%c0%af.env`, { method: 'HEAD' }));
      expect(res?.status).toBe(400);
      expect(await res?.text()).toBe('');
    });
  });

  describe('scanner probe paths', () => {
    it.each([
      '/wp-admin/admin-ajax.php',
      '/en/wp-json/bricks/v1/render_element',
      '/ar/wp-json/wp/v2/users',
      '/wp-content/plugins/backup-backup/includes/backup-heart.php',
      '/wp-content/plugins/contact-form-7-db/img/upload.php',
      '/wp-content/plugins/formcraft/file-upload/server/content/upload.php',
      '/wp-includes/wlwmanifest.xml',
      '/wp-login.php',
      '/xmlrpc.php',
      '/en/shell.php',
      '/.env',
      '/.env.production',
      '/.git/config',
      '/.htaccess',
      '/%77p-admin/admin-ajax.php',
      '/.%65nv',
    ])('rejects POST %s with 404 Not Found even with malformed multipart body', async (path) => {
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
          body: MALFORMED_MULTIPART_MISSING_NAME,
        }),
      );
      expect(res?.status).toBe(404);
      expect(res?.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    });

    it('rejects GET probes to /.env and /wp-admin with 404', async () => {
      expect((await rejectMalformedRequest(new Request(`${ORIGIN}/.env`)))?.status).toBe(404);
      expect((await rejectMalformedRequest(new Request(`${ORIGIN}/wp-admin/`)))?.status).toBe(404);
    });
  });

  describe('malformed multipart/form-data on non-API POST routes', () => {
    it.each(['/en', '/en/nonexistent-route', '/en/upload', '/cgi-bin/upload'])(
      'rejects non-action POST %s when Content-Disposition is missing a name',
      async (path) => {
        const res = await rejectMalformedRequest(
          new Request(`${ORIGIN}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
            body: MALFORMED_MULTIPART_MISSING_NAME,
          }),
        );
        expect(res?.status).toBe(400);
      },
    );

    it.each([
      'multipart/form-data',
      'multipart/form-data;',
      'multipart/form-data; boundary=',
      'multipart/form-data; boundary=""',
      'multipart/form-data; boundary="',
      'multipart/form-data; boundary="   "',
    ])('rejects missing or empty boundary (%s) with 400', async (contentType) => {
      expect(hasMultipartBoundary(contentType)).toBe(false);
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}/en`, {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: 'garbage',
        }),
      );
      expect(res?.status).toBe(400);
    });

    it('rejects garbage non-multipart body when Content-Type claims multipart/form-data', async () => {
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}/en/some-page`, {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
          body: 'not actually multipart',
        }),
      );
      expect(res?.status).toBe(400);
    });

    it('rejects oversized non-action multipart POST with 413', async () => {
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}/en/some-page`, {
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=----probe',
            'content-length': String(MAX_NON_ACTION_MULTIPART_BYTES + 1),
          },
          body: 'x',
        }),
      );
      expect(res?.status).toBe(413);
    });

    it('rejects oversized streamed non-action multipart POST without Content-Length with 413', async () => {
      let chunksEmitted = 0;
      let cancelled = false;
      const chunk = new Uint8Array(256 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted += 1;
          if (chunksEmitted <= 40) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const req = new Request(`${ORIGIN}/en/some-page`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      const res = await rejectMalformedRequest(req);
      expect(res?.status).toBe(413);
      // Stopped well before the full 10 MiB (40 chunks) stream — bounded near the 1 MiB cap.
      expect(chunksEmitted).toBeLessThanOrEqual(8);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(cancelled).toBe(true);
    });

    it('rejects oversized non-action multipart POST with spoofed small Content-Length with 413', async () => {
      const oversized = 'a'.repeat(MAX_NON_ACTION_MULTIPART_BYTES + 1024);
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}/en/some-page`, {
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=----probe',
            'content-length': '10',
          },
          body: oversized,
        }),
      );
      expect(res?.status).toBe(413);
    });

    it.each(['/%61pi/contact', '/API/contact'])(
      'does not exempt percent-encoded or uppercase %s from the malformed multipart guard',
      async (path) => {
        const res = await rejectMalformedRequest(
          new Request(`${ORIGIN}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
            body: MALFORMED_MULTIPART_MISSING_NAME,
          }),
        );
        expect(res?.status).toBe(400);
      },
    );

    it('rejects Next-Action multipart POST when Content-Type has no boundary', async () => {
      const res = await rejectMalformedRequest(
        new Request(`${ORIGIN}/en/profile/edit`, {
          method: 'POST',
          headers: {
            'next-action': '7f1234567890abcdef',
            'content-type': 'multipart/form-data',
          },
          body: 'x',
        }),
      );
      expect(res?.status).toBe(400);
    });
  });

  describe('legitimate routes, Server Actions, and API endpoints pass through untouched', () => {
    it.each([
      '/',
      '/en',
      '/ar/video/abc123',
      '/en/@some.handle',
      '/en/@wp-admin',
      '/en/%40some.handle',
      '/en/@handle.php',
      '/en/c/channel.php',
      '/en/u/@user.php',
      '/ar/%D8%A7%D9%84%D8%B9%D8%B1%D8%A8%D9%8A%D8%A9',
      '/en/search?q=hello%20world',
      '/en/video/wp-admin-tutorial',
      '/.well-known/apple-app-site-association',
      '/.well-known/assetlinks.json',
      '/operations/agents',
    ])('allows GET %s', async (path) => {
      expect(isProbePath(decodeRequestPathname(new URL(`${ORIGIN}${path}`).pathname)!)).toBe(false);
      expect(await rejectMalformedRequest(new Request(`${ORIGIN}${path}`))).toBeNull();
    });

    it('allows Next.js Server Actions with Next-Action header and text/plain body', async () => {
      const req = new Request(`${ORIGIN}/en/videos`, {
        method: 'POST',
        headers: {
          'next-action': '7f1234567890abcdef',
          'content-type': 'text/plain;charset=UTF-8',
        },
        body: '["en"]',
      });
      expect(await rejectMalformedRequest(req)).toBeNull();
      expect(await req.text()).toBe('["en"]');
    });

    it('allows Next.js Server Actions with Next-Action header and multipart/form-data without consuming the body', async () => {
      const req = new Request(`${ORIGIN}/en/profile/edit`, {
        method: 'POST',
        headers: {
          'next-action': '7f1234567890abcdef',
          'content-type': 'multipart/form-data; boundary="----WebKitFormBoundary123"',
          'content-length': String(5 * 1024 * 1024),
        },
        body: VALID_MULTIPART_ACTION,
      });
      expect(hasMultipartBoundary(req.headers.get('content-type')!)).toBe(true);
      expect(await rejectMalformedRequest(req)).toBeNull();
      expect(req.bodyUsed).toBe(false);
    });

    it('allows valid progressive-enhancement form POST without Next-Action and keeps the original body readable', async () => {
      const req = new Request(`${ORIGIN}/en`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=----valid' },
        body: VALID_MULTIPART_ACTION,
      });
      expect(await rejectMalformedRequest(req)).toBeNull();
      const fd = await req.formData();
      expect(fd.has('$ACTION_ID_abc123')).toBe(true);
    });

    it('allows /api/* POST routes untouched, even with multipart/form-data', async () => {
      const req = new Request(`${ORIGIN}/api/contact`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=----probe' },
        body: MALFORMED_MULTIPART_MISSING_NAME,
      });
      expect(await rejectMalformedRequest(req)).toBeNull();
      expect(req.bodyUsed).toBe(false);
    });
  });

  describe('worker.ts wiring', () => {
    it('runs rejectMalformedRequest before openNext.fetch', () => {
      const worker = readFileSync(join(process.cwd(), 'worker.ts'), 'utf8');
      const rejectAt = worker.indexOf('rejectMalformedRequest(request)');
      const openNextAt = worker.indexOf('openNext as Handler');
      expect(rejectAt).toBeGreaterThan(-1);
      expect(openNextAt).toBeGreaterThan(rejectAt);
    });
  });
});
