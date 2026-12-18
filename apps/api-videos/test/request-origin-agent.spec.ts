/** AUN-AGENTS-LOCAL §4.3: the X-AUN-Agent marker as a display name, and origins that carry it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_NAME_MAX, sanitizeAgentName, scrubOrigin } from '@al-ummah/shared-types';

test('sanitizeAgentName decodes Core’s percent-encoding and keeps plain names', () => {
  assert.equal(sanitizeAgentName('Claude'), 'Claude');
  assert.equal(sanitizeAgentName('  Claude   Code  '), 'Claude Code');
  assert.equal(sanitizeAgentName(encodeURIComponent('مساعد الكتابة')), 'مساعد الكتابة');
  assert.equal(sanitizeAgentName('100%25 sure'), '100% sure');
});

test('sanitizeAgentName keeps invalid percent sequences literal and decodes the valid runs', () => {
  assert.equal(sanitizeAgentName('50% off'), '50% off');
  assert.equal(sanitizeAgentName('Claude%ZZ %D8%B9'), 'Claude%ZZ ع');
  // A lone lead byte stays as it was
  assert.equal(sanitizeAgentName('x%D8'), 'x%D8');
});

test('sanitizeAgentName strips control, bidi and zero-width characters', () => {
  assert.equal(sanitizeAgentName('Cl\u0000au\u0007de'), 'Cl au de');
  assert.equal(sanitizeAgentName(encodeURIComponent('\u202EClaude\u202C\u200B')), 'Claude');
  assert.equal(sanitizeAgentName('a%0Ab%0D%0Ac\u2028d'), 'a b c d');
  assert.equal(sanitizeAgentName('\u200B\u202E'), undefined);
  assert.equal(sanitizeAgentName('   '), undefined);
  assert.equal(sanitizeAgentName(''), undefined);
  assert.equal(sanitizeAgentName(null), undefined);
});

test('sanitizeAgentName caps at 64 characters without splitting a surrogate pair', () => {
  assert.equal(AGENT_NAME_MAX, 64);
  assert.equal(sanitizeAgentName('a'.repeat(200)), 'a'.repeat(64));
  assert.equal(sanitizeAgentName(encodeURIComponent('ع'.repeat(100))), 'ع'.repeat(64));
  const emoji = sanitizeAgentName('🤖'.repeat(70))!;
  assert.equal(Array.from(emoji).length, 64);
  assert.ok(!/[\uD800-\uDBFF]$/.test(emoji));
  // A huge header is bounded before any work
  assert.equal(sanitizeAgentName('%41'.repeat(100_000)), 'A'.repeat(64));
});

test('scrubOrigin keeps a reported agent name only with agentReported', () => {
  const base = { surface: 'macos', source: 'direct', device: 'desktop' };
  assert.deepEqual(scrubOrigin({ ...base, agentName: 'Claude', agentReported: true }), { ...base, agentName: 'Claude', agentReported: true });
  assert.deepEqual(scrubOrigin({ ...base, agentName: 'Claude' }), base);
  assert.deepEqual(scrubOrigin({ ...base, agentName: '\u202E', agentReported: true }), base);
  assert.deepEqual(scrubOrigin({ ...base, agentName: 7, agentReported: true }), base);
  assert.equal(scrubOrigin({ ...base, agentName: 'x'.repeat(100), agentReported: true })?.agentName, 'x'.repeat(64));
});
