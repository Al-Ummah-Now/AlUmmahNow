/**
 * Saved brand settings in mail and pages (packages/tenancy saved.ts): the sender, reply-to and guidelines
 * an admin set are used; with nothing saved Al Ummah Now's mail is as it was; another brand never gets
 * Al Ummah Now's values; GET /public/brand gives the pages' settings and never the mail ones.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { brandOf, brandOfEnv, registerTestTenant, setSavedSettingsForTest, type SavedTenantSettings } from '@al-ummah/tenancy';
import { tenantEnv } from '@al-ummah/tenancy/worker';
import { sendContactEmail, type RenderedEmail } from '../src/lib/contact-email';
import { renderWarningEmail } from '../src/lib/warning-mail';
import { publicBrandSettingsRoute } from '../src/routers/brandSettings.router';
import { testTenant } from '../../../packages/tenancy/test/fixture';

const at = '2026-12-20T00:00:00.000Z';
const saved = (values: Record<string, string>): SavedTenantSettings => Object.fromEntries(Object.entries(values).map(([path, value]) => [path, { value, by: 'usr_admin1', at }]));
const aunEnv = () => ({ ENVIRONMENT: 'production', RESEND_API_KEY: 'k' });
const mail: RenderedEmail = { to: 'viewer@example.org', subject: 'Hi', text: 'Hi', html: '<p>Hi</p>' };

/** The JSON body sendContactEmail posts to Resend. */
async function sent(env: object, email: RenderedEmail = mail): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ id: 're_1' }), { status: 200 });
  }) as unknown as typeof fetch;
  await sendContactEmail(env, email, { fetchImpl });
  return body;
}

let remove = () => {};
beforeEach(() => {
  remove = registerTestTenant(testTenant());
  setSavedSettingsForTest();
});
afterEach(() => {
  setSavedSettingsForTest();
  remove();
});

describe('saved brand settings in mail', () => {
  it("with nothing saved, Al Ummah Now's mail leaves as before", async () => {
    setSavedSettingsForTest('default', {});
    const body = await sent(aunEnv());
    assert.equal(body.from, brandOf().email.from);
    assert.equal(body.reply_to, undefined);
  });

  it('uses the saved sender and reply-to, over CONTACT_FROM; a reply-to of the mail itself still wins', async () => {
    setSavedSettingsForTest('default', saved({ 'emails.senderName': 'Ummah Team', 'emails.senderAddress': 'team@alummahnow.net', 'emails.replyTo': 'replies@example.org' }));
    const body = await sent({ ...aunEnv(), CONTACT_FROM: 'Local <local@example.org>' });
    assert.equal(body.from, 'Ummah Team <team@alummahnow.net>');
    assert.equal(body.reply_to, 'replies@example.org');
    assert.equal((await sent(aunEnv(), { ...mail, replyTo: 'inbox@alummahnow.net' })).reply_to, 'inbox@alummahnow.net');
  });

  it("gives another brand its own sender and settings, never Al Ummah Now's", async () => {
    setSavedSettingsForTest('default', saved({ 'emails.replyTo': 'replies@example.org' }));
    const env = tenantEnv({ ...aunEnv(), RESEND_API_KEY__TESTBRAND: 'k2' }, 'testbrand');
    const body = await sent(env);
    assert.equal(body.from, 'Test Brand <hello@testbrand.test>');
    assert.equal(body.reply_to, undefined);
    setSavedSettingsForTest('testbrand', saved({ 'emails.senderName': 'Saved Test', 'legal.guidelines': 'https://rules.example.org/{lang}/' }));
    assert.equal((await sent(env)).from, 'Saved Test <hello@testbrand.test>');
    const warning = renderWarningEmail({ brand: brandOfEnv(env), to: 'a@example.org', name: 'A', locale: 'ar', reasonCode: 'spam', count: 1, origin: 'https://testbrand.test' } as never);
    assert.match(warning.html, /https:\/\/rules\.example\.org\/ar\//);
    assert.doesNotMatch(warning.html + warning.text, /alummahnow|Al Ummah Now|الأمة الآن/);
  });
});

describe('GET /public/brand', () => {
  const app = new Hono();
  app.get('/public/brand', (c) => publicBrandSettingsRoute(c as never));

  it("gives the host's brand's page settings and never its mail ones", async () => {
    setSavedSettingsForTest('testbrand', saved({ 'identity.name.en': 'Saved Test', 'legal.terms': 'https://rules.example.org/terms', 'emails.replyTo': 'replies@example.org' }));
    setSavedSettingsForTest('default', {});
    const env = tenantEnv({}, 'testbrand');
    const res = await app.request('https://api.testbrand.test/public/brand', {}, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60');
    assert.deepEqual(await res.json(), { 'identity.name.en': 'Saved Test', 'legal.terms': 'https://rules.example.org/terms' });
    assert.deepEqual(await (await app.request('https://admin.api.alummahnow.net/public/brand', {}, {})).json(), {});
  });
});
