import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { brandOf } from '@al-ummah/tenancy';
import { alUmmahNowIn, MADE_UP_TENANT } from '@al-ummah/tenancy/testing';
import { allEmails } from './all-emails';

const hostsOf = (domain: string) => ({ web: `https://videos.${domain}`, admin: `https://admin.${domain}`, www: `https://www.${domain}`, status: `https://status.${domain}` });

describe('emails carry the brand of the tenant they are sent for', () => {
  const { brand } = MADE_UP_TENANT;

  for (const mail of allEmails(brand, hostsOf('palmgrove.test'))) {
    it(`${mail.id}: nothing of Al Ummah Now for another brand`, () => {
      for (const part of ['subject', 'html', 'text'] as const) assert.deepEqual(alUmmahNowIn(mail[part]), [], part);
      assert.doesNotMatch(mail.subject + mail.html + mail.text, /\{[a-zA-Z]+\}/, 'every placeholder is filled');
      assert.ok(mail.html.includes(brand.logo.email));
    });
  }

  it('Al Ummah Now keeps its own name and logo', () => {
    const mails = allEmails(brandOf(), hostsOf('alummahnow.net'));
    for (const mail of mails) {
      assert.ok(mail.html.includes('https://www.alummahnow.net/brand/alummah-now-logo-email.png'), mail.id);
      assert.match(mail.html, mail.id.endsWith('.ar') ? /الأمة الآن/ : /Al Ummah Now/, mail.id);
    }
  });
});
