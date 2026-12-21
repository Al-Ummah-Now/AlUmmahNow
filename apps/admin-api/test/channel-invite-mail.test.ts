/**
 * Channel team email invitations (lib/channel-invite-mail.ts): rendered in English or Arabic,
 * delivered at most once via CONTACT_MAIL_QUEUE with Idempotency-Key, and skipped when the
 * invitation is no longer pending (404 from api-videos).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { ChannelInviteMail, ChannelInviteMailJob } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { contactMailConsumer } from '../src/lib/contact-mail-queue';
import { processChannelInviteMailJob, renderChannelInviteEmail } from '../src/lib/channel-invite-mail';
import { sqliteD1 } from './d1-sqlite';

const MAIL: ChannelInviteMail = {
  inviteId: 'inv_1',
  to: 'sara@example.org',
  role: 'admin',
  expiresAt: '2026-12-01T12:00:00.000Z',
  channel: { id: 'ch_1', name: 'Morning Adhkar', nameLocalized: { en: 'Morning Adhkar', ar: 'أذكار الصباح' } },
  inviter: { name: 'Bilal Ahmed', nameLocalized: { en: 'Bilal Ahmed', ar: 'بلال أحمد' } },
};

function setup(mail: ChannelInviteMail | null) {
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const paths: string[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'internal-key',
    ENVIRONMENT: 'production',
    RESEND_API_KEY: 'k',
    VIDEOS_WEB_URL: 'https://alummahnow.net',
    VIDEOS: {
      async fetch(input: string) {
        const path = new URL(input).pathname.replace('/internal/admin', '');
        paths.push(path);
        if (path === '/channel-invite-mails/inv_1') {
          return mail ? answer(200, { success: true, result: mail }) : answer(404, { success: false, code: 'nothing_to_send' });
        }
        return answer(404, { success: false });
      },
    },
  };
  return { env, paths };
}

function msg(inviteId = 'inv_1', attempts = 1) {
  const body: ChannelInviteMailJob = { v: 1, kind: 'channel_invite', inviteId };
  const m = { id: 'q1', body, attempts, acked: false, retried: undefined as undefined | { delaySeconds?: number } };
  return Object.assign(m, { ack: () => void (m.acked = true), retry: (o?: { delaySeconds?: number }) => void (m.retried = o ?? {}) });
}

describe('channel invite emails', () => {
  const realFetch = globalThis.fetch;
  let sent: { body: Record<string, unknown>; key?: string }[] = [];
  let respond: () => Response;

  beforeEach(() => {
    sent = [];
    respond = () => new Response(JSON.stringify({ id: 're_1' }), { status: 200 });
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push({ body: JSON.parse(String(init.body)), key: (init.headers as Record<string, string>)['Idempotency-Key'] });
      return respond();
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('renders English and Arabic with role, expiry, and channel-invites link', () => {
    const en = renderChannelInviteEmail({ brand: brandOf(), mail: MAIL, locale: 'en', origin: 'https://alummahnow.net' });
    assert.equal(en.to, 'sara@example.org');
    assert.equal(en.subject, 'You’re invited to join Morning Adhkar as Channel admin');
    assert.match(en.text, /Bilal Ahmed invited you to help manage Morning Adhkar as Channel admin\./);
    assert.match(en.text, /https:\/\/alummahnow\.net\/en\/settings\/channel-invites/);
    assert.match(en.text, /1 December 2026/);
    assert.match(en.html, /dir="ltr"/);

    const ar = renderChannelInviteEmail({ brand: brandOf(), mail: MAIL, locale: 'ar', origin: 'https://alummahnow.net' });
    assert.equal(ar.subject, 'دعوة للانضمام إلى القناة أذكار الصباح بدور مشرف قناة');
    assert.match(ar.text, /دعاك بلال أحمد للمساعدة في إدارة القناة أذكار الصباح بدور مشرف قناة\./);
    assert.match(ar.text, /https:\/\/alummahnow\.net\/ar\/settings\/channel-invites/);
    assert.match(ar.text, /١ ديسمبر ٢٠٢٦/);
    assert.match(ar.html, /dir="rtl"/);
    assert.doesNotMatch(ar.text.replace(/https?:\S+/g, ''), /[A-Za-z0-9]/);
  });

  it('auto-selects Arabic when the channel only has an Arabic name', () => {
    const arOnly: ChannelInviteMail = {
      ...MAIL,
      channel: { id: 'ch_2', name: 'أذكار الصباح' },
      inviter: { name: 'بلال' },
    };
    const rendered = renderChannelInviteEmail({ brand: brandOf(), mail: arOnly, origin: 'https://alummahnow.net' });
    assert.match(rendered.html, /dir="rtl"/);
    assert.match(rendered.text, /\/ar\/settings\/channel-invites/);
  });

  it('delivers once through contactMailConsumer with Idempotency-Key and skips 404 (cancelled/accepted)', async () => {
    const s = setup(MAIL);
    const m = msg('inv_1');
    await contactMailConsumer({ messages: [m] }, s.env as never);
    assert.ok(m.acked);
    assert.deepEqual(s.paths, ['/channel-invite-mails/inv_1']);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body.to, ['sara@example.org']);
    assert.equal(sent[0].key, 'channel-invite-inv_1');

    // Cancelled / expired invite -> 404 -> acked, nothing sent
    const gone = setup(null);
    assert.equal(await processChannelInviteMailJob(gone.env as never, msg('inv_1')), 'done');
    assert.equal(sent.length, 1);

    // Retryable 503 -> retry
    respond = () => new Response('busy', { status: 503 });
    assert.equal(await processChannelInviteMailJob(s.env as never, msg('inv_1', 1)), 'retry');
  });
});
