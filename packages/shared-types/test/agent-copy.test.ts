import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_COPY, agentCopy, auditViaLabel } from '../src/agent-copy.ts';

test('agent copy is bilingual, with the same placeholders and the Arabic rules', () => {
  for (const [key, entry] of Object.entries(AGENT_COPY)) {
    const names = (s: string) => [...s.matchAll(/\{([a-zA-Z]+)(?:\}|, plural,)/g)].map((m) => m[1]).sort().join();
    assert.equal(names(entry.ar), names(entry.en), key);
    // The plural select's own keywords are not text people read
    const ar = entry.ar.replace(/\{[a-zA-Z]+, plural,/g, '').replace(/\b(?:one|two|few|many|other) \{/g, '').replace(/\{[a-zA-Z]+\}/g, '');
    assert.ok(!/[A-Za-z0-9,"]/.test(ar), `${key}: Latin letter, ASCII digit, Latin comma or straight quote in Arabic`);
    assert.ok(!/فيديو/.test(ar), `${key}: «فيديو» instead of «مرئي»`);
    assert.ok(!/['"]/.test(entry.en), `${key}: straight quote in English`);
  }
});

test('agentCopy fills numbers in the reader’s digits and keeps text as given', () => {
  assert.equal(agentCopy('confirm_bulk_delete', 'en', { count: 12 }), 'Move 12 videos to Trash? They can be restored for 30 days.');
  assert.equal(agentCopy('confirm_bulk_delete', 'en', { count: 1 }), 'Move 1 video to Trash? They can be restored for 30 days.');
  assert.ok(agentCopy('confirm_bulk_delete', 'ar', { count: 2 }).startsWith('نقل مرئيين إلى'));
  assert.ok(agentCopy('confirm_bulk_delete', 'ar', { count: 12 }).startsWith('نقل ١٢ مرئيًا إلى'));
  assert.ok(agentCopy('confirm_bulk_publish', 'ar', { count: 3 }).startsWith('جعل ٣ مرئيات عامة الآن'));
  assert.equal(agentCopy('audit_via_label', 'ar', { clientName: 'Claude' }), 'عبر Claude');
});

test('auditViaLabel: Studio marker, agent token app, or a person’s own action (AUN-AGENTS-LOCAL §4.3)', () => {
  const studio = { clientId: '950e2b3b-6353-4472-affe-7c1f57f4e6a4', agentName: 'Claude', agentReported: true };
  assert.equal(auditViaLabel(studio, 'en'), 'via Claude in Studio');
  assert.equal(auditViaLabel(studio, 'ar'), 'عبر Claude في الاستوديو');
  assert.equal(auditViaLabel({ ...studio, agentName: 'مساعد' }, 'ar'), 'عبر مساعد في الاستوديو');
  // A name without agentReported is not Studio's marker
  assert.equal(auditViaLabel({ agentName: 'Claude' }, 'en'), undefined);
  assert.equal(auditViaLabel({ clientId: 'aun-cli', clientName: 'Claude' }, 'en'), 'via Claude');
  assert.equal(auditViaLabel({ clientId: 'aun-cli' }, 'ar'), 'عبر aun-cli');
  assert.equal(auditViaLabel({}, 'en'), undefined);
  assert.equal(auditViaLabel(undefined, 'en'), undefined);
});

test('auditViaOf keeps only the via fields, cleaned and bounded (#2411)', async () => {
  const { auditViaOf, auditViaFromJson, AUDIT_CLIENT_NAME_MAX, AUDIT_AGENT_NAME_MAX, AUDIT_CLIENT_ID_MAX } = await import('../src/agent-copy.ts');
  // Studio's marked call: the client and the reported agent
  assert.deepEqual(
    auditViaOf({ surface: 'windows', device: 'desktop', country: 'EG', clientId: 'aun-studio-desktop', agentName: 'Claude', agentReported: true }),
    { clientId: 'aun-studio-desktop', agentName: 'Claude', agentReported: true },
  );
  // An agent token: client id and name only
  assert.deepEqual(auditViaOf({ surface: 'api', clientId: 'https://claude.ai/oauth', clientName: 'Claude' }), { clientId: 'https://claude.ai/oauth', clientName: 'Claude' });
  // A person's own action, legacy rows, junk
  for (const value of [undefined, null, {}, { surface: 'web', device: 'phone' }, 'x', 42, [], { clientId: 7, clientName: '   ' }]) assert.equal(auditViaOf(value), undefined);
  // agentReported only as true and only with a name
  assert.deepEqual(auditViaOf({ clientId: 'c', agentReported: true }), { clientId: 'c' });
  assert.deepEqual(auditViaOf({ clientId: 'c', agentName: 'Claude', agentReported: 'true' }), { clientId: 'c', agentName: 'Claude' });
  // Control, bidi and zero-width characters go; whitespace collapses; lengths are bounded
  assert.deepEqual(auditViaOf({ clientName: ' Evil‮ppa​\nName\t ', agentName: 'Cl\u0000aude' }), { clientName: 'Evilppa Name', agentName: 'Cl aude' });
  const long = auditViaOf({ clientId: 'i'.repeat(5000), clientName: 'n'.repeat(5000), agentName: 'ع'.repeat(5000) })!;
  assert.equal(long.clientId!.length, AUDIT_CLIENT_ID_MAX);
  assert.equal(long.clientName!.length, AUDIT_CLIENT_NAME_MAX);
  assert.equal(Array.from(long.agentName!).length, AUDIT_AGENT_NAME_MAX);
  // Stored JSON: legacy rows (null, no via fields, unreadable) give undefined
  assert.equal(auditViaFromJson(null), undefined);
  assert.equal(auditViaFromJson('{"surface":"admin","device":"desktop"}'), undefined);
  assert.equal(auditViaFromJson('{not json'), undefined);
  assert.deepEqual(auditViaFromJson('{"surface":"api","clientId":"c1","clientName":"Cursor"}'), { clientId: 'c1', clientName: 'Cursor' });
});

test('auditViaLabel renders stored rows in en and ar, and nothing for legacy rows (#2411)', async () => {
  const { auditViaFromJson } = await import('../src/agent-copy.ts');
  const studio = auditViaFromJson('{"clientId":"aun-studio-desktop","agentName":"Claude","agentReported":true}');
  assert.equal(auditViaLabel(studio, 'en'), 'via Claude in Studio');
  assert.equal(auditViaLabel(studio, 'ar'), 'عبر Claude في الاستوديو');
  const token = auditViaFromJson('{"clientId":"c1","clientName":"Cursor"}');
  assert.equal(auditViaLabel(token, 'en'), 'via Cursor');
  assert.equal(auditViaLabel(token, 'ar'), 'عبر Cursor');
  assert.equal(auditViaLabel(auditViaFromJson('{"clientId":"c1"}'), 'en'), 'via c1');
  assert.equal(auditViaLabel(auditViaFromJson(null), 'en'), undefined);
  assert.equal(auditViaLabel(auditViaFromJson('{"surface":"web"}'), 'ar'), undefined);
});
