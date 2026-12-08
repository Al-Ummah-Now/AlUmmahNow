import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_COPY, agentCopy, auditViaLabel } from '../src/agent-copy.ts';

test('agent copy is bilingual, with the same placeholders and the Arabic rules', () => {
  for (const [key, entry] of Object.entries(AGENT_COPY)) {
    const names = (s: string) => (s.match(/\{[a-zA-Z]+\}/g) ?? []).sort().join();
    assert.equal(names(entry.ar), names(entry.en), key);
    const ar = entry.ar.replace(/\{[a-zA-Z]+\}/g, '');
    assert.ok(!/[A-Za-z0-9,"]/.test(ar), `${key}: Latin letter, ASCII digit, Latin comma or straight quote in Arabic`);
    assert.ok(!/فيديو/.test(ar), `${key}: «فيديو» instead of «مرئي»`);
    assert.ok(!/['"]/.test(entry.en), `${key}: straight quote in English`);
  }
});

test('agentCopy fills numbers in the reader’s digits and keeps text as given', () => {
  assert.equal(agentCopy('confirm_bulk_delete', 'en', { count: 12 }), 'Move 12 videos to Trash? They can be restored for 30 days.');
  assert.ok(agentCopy('confirm_bulk_delete', 'ar', { count: 12 }).startsWith('نقل ١٢ من المرئيات'));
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
