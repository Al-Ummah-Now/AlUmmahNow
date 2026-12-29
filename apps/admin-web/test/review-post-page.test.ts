/** The review page of a post: every picture and the text of the version under review, and which stay blurred. */
import { stubModule } from './support/next-navigation-stub';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { UndoToastProvider } from '../src/components/undo/UndoToast';

// tsx compiles the components' JSX in classic mode: they read the global React
(globalThis as unknown as { React: unknown }).React = React;
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), {});
const { ReviewWorkspace } = require('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace') as typeof import('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace');

const HOST = 'images.example.org';
const url = (name: string) => `https://${HOST}/${name}`;
const AT = '2026-12-20T10:00:00.000Z';
const REVIEW = {
  id: 'r1', subject_type: 'post', subject_id: 'ch1/p1', channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', trigger: null, route: 'hold', risk: 0.5, nsfw: 0, escalate: 0, hold_cause: 'animated', top_category: 'animated', findings_count: 1, partial: 0,
  created_at: AT, checked_at: AT, sla_due_at: null, assigned_to: null, decided_at: null, decided_by: null, decision: null, reason_code: null, note: null, undo_until: null, appeal_of: null, appeal_message: null,
};
const GIF = { id: 'f1', source: 'image', category: 'animated', score: 1, at_ms: null, end_ms: null, media_key: url('b.gif'), text: null, quran_ref: null, model: 'none', rationale: null, answer: null, earlier_answer: null, decisive: 1 };
const SUBJECT = { id: 'p1', title: 'Cards', description: 'The new text', tags: [], currentStatus: 'in_review', pictures: [url('a.jpg'), url('b.gif'), 'https://elsewhere.example.com/c.jpg'], edit: true };

function page({ locale = 'en', review = {}, subject = SUBJECT as object | null, findings = [GIF] as object[] } = {}) {
  const detail = { review: { ...REVIEW, ...review }, findings, history: [], subject, manifestKey: null, answers: { right: 0, wrong: 0, open: 0 }, missed: [], clean: null } as never;
  const workspace = React.createElement(ReviewWorkspace, { detail, media: { playUrl: null, videoUrl: null, poster: null }, pictureHosts: [HOST] });
  return renderToStaticMarkup(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(UndoToastProvider as unknown as React.FC<Record<string, unknown>>, {}, workspace)));
}
const blurred = (html: string) => [...html.matchAll(/data-testid="review-post-picture" data-blurred="(true|false)"/g)].map((m) => m[1] === 'true');

it('shows the pictures and the text, says that it is an edit, and no player', () => {
  const html = page();
  assert.match(html, /data-testid="review-post-edit"/);
  assert.match(html, /The new text/);
  assert.match(html, />Decisions on this post</);
  assert.match(page({ review: { subject_type: 'avatar' } }), />Decisions on this item</);
  assert.ok(!html.includes('review-speed-'));
  assert.ok(!html.includes('review-metadata'));
  const hosts = [...html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((m) => new URL(m[1]!).hostname);
  assert.deepEqual([...new Set(hosts)], [HOST], 'a picture on another site is never requested');
  assert.match(html, /This picture is on another site/);
  assert.match(page({ locale: 'ar' }), /نسخة معدّلة/);
  assert.ok(!page({ subject: { ...SUBJECT, edit: false } }).includes('review-post-edit'));
});

it('a picture that moves stays blurred until it is shown, the others only when the review is about nudity', () => {
  assert.deepEqual(blurred(page()), [false, true]);
  assert.deepEqual(blurred(page({ review: { nsfw: 1 } })), [true, true]);
});

it('that a picture moves is said in words, and is not asked about as right or wrong', () => {
  const html = page();
  assert.match(html, /data-testid="review-flag-animated"/);
  for (const id of ['review-flag-right', 'review-flag-sure', 'review-answers-count']) assert.ok(!html.includes(`"${id}"`), id);
});

it('says so when the post is not there', () => assert.match(page({ subject: null }), /data-testid="review-post-gone"/));
