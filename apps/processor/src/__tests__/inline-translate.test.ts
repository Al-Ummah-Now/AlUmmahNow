/**
 * Inline title/description translation (AUN-CAPTIONS §5.8) and viewer-side titles (§5.9) in the
 * processor: {…} Quran quotations are never machine-translated (kept as written, with their
 * reference when unique), the inline budget refuses once spent, and the viewer-title queue writes
 * back to api-videos. Fixture translator only: no AI.
 */
jest.mock('../moderation/budget', () => ({ reserveBudget: jest.fn(async () => true), settleBudget: jest.fn(async () => undefined) }));
jest.mock('../moderation/usage', () => ({ recordUsage: jest.fn(async () => 10) }));

// Exercise the real parsing and translation paths with an injected mock AI binding.
jest.mock('../review/provider', () => ({ ...jest.requireActual('../review/provider'), assertRealAiAllowed: jest.fn() }));

import { MessageType, QuranIndex, checkTranslatedBatch, translationSystemPrompt } from '@al-ummah/shared-types';
import { reserveBudget } from '../moderation/budget';
import { handleInternalTranslate, parseInternalTranslate, processMetadataTranslateMessages, quotationReference, translateWithBudget } from '../captions/inline';
import { FixtureTranslator } from '../captions/translator';
import { miniQuranRows } from './fixtures/quran-mini';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn(), request: jest.fn() } as never;
const index = new QuranIndex(QuranIndex.build(miniQuranRows(), 'v-test', new Date().toISOString()));
const IKHLAS = 'قل هو الله احد الله الصمد';
const env = { REPORTS_DB: {} as never, TRANSLATION_PROVIDER: 'fixture', INTERNAL_API_KEY: 'internal', ERRORS_INGEST_URL: 'https://admin.example/internal/errors' };

beforeEach(() => {
  (reserveBudget as jest.Mock).mockResolvedValue(true);
  globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
});

describe('inline translation', () => {
  it('keeps {…} Quran quotations as written and adds a unique reference', async () => {
    const out = await translateWithBudget(env, { items: [{ id: 't', text: `تفسير {${IKHLAS}} للشيخ` }], from: 'ar', to: 'en', provider: 'workers-ai', dailyBudgetUsd: 1 }, logger, undefined, { translator: new FixtureTranslator(), index });
    const text = out.items[0]!.text;
    expect(text).toContain(`{${IKHLAS}}`);
    expect(text).toMatch(/\(Quran 112:1/);
    expect(out.items[0]!.quran?.[0]!.range).toMatch(/^112:1/);
    expect(text).not.toContain('تفسير');
  });

  it('a quotation-only title is never sent to a model', async () => {
    const translator = { provider: 'workers-ai' as const, translate: jest.fn() };
    const out = await translateWithBudget(env, { items: [{ id: 't', text: `{${IKHLAS}}` }], from: 'ar', to: 'en', provider: 'workers-ai', dailyBudgetUsd: 1 }, logger, undefined, { translator, index });
    expect(translator.translate).not.toHaveBeenCalled();
    expect(out.items[0]!.text.startsWith(`{${IKHLAS}}`)).toBe(true);
  });

  it('bulk: refuses Quran outside {…}, keeps {…} as written and translates the rest', async () => {
    const items = [{ id: 'bare', text: `تلاوة ${IKHLAS}` }, { id: 'braced', text: `تفسير {${IKHLAS}} للشيخ` }, { id: 'plain', text: 'درس في الصبر' }];
    const translator = new FixtureTranslator();
    const translate = jest.spyOn(translator, 'translate');
    const out = await translateWithBudget(env, { items, from: 'ar', to: 'en', provider: 'workers-ai', dailyBudgetUsd: 1, mode: 'bulk' }, logger, undefined, { translator, index });
    const byId = Object.fromEntries(out.items.map((i) => [i.id, i]));
    expect(byId.bare).toMatchObject({ text: '', refused: 'quran' });
    expect(byId.braced!.text).toContain(`{${IKHLAS}}`);
    expect(byId.plain!.text).not.toBe('');
    expect(JSON.stringify(translate.mock.calls.map((c) => c[0]))).not.toContain(IKHLAS);
  });

  it('bulk: Arabic is not translated while the Quran index cannot be read; English still is', async () => {
    const translator = new FixtureTranslator();
    const translate = jest.spyOn(translator, 'translate');
    const run = (text: string, from: string, to: string) =>
      translateWithBudget(env, { items: [{ id: 'a', text }], from, to, provider: 'workers-ai', dailyBudgetUsd: 1, mode: 'bulk' }, logger, undefined, { translator, index: null });
    await expect(run('درس في الصبر', 'ar', 'en')).rejects.toThrow('Quran index');
    expect(translate).not.toHaveBeenCalled();
    expect((await run('A lesson', 'en', 'ar')).items[0]!.text).not.toBe('');
  });

  it('no reference for text not found in the Quran', () => {
    expect(quotationReference(index, 'كلام عادي ليس من القرآن')).toBeNull();
    expect(quotationReference(null, IKHLAS)).toBeNull();
  });

  it('refuses once the day’s budget is spent and tells the admin', async () => {
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    const res = await handleInternalTranslate(
      new Request('https://p/internal/translate', { method: 'POST', body: JSON.stringify({ items: [{ id: 't', text: 'A talk' }], from: 'en', to: 'ar', provider: 'workers-ai', dailyBudgetUsd: 0.6, feature: 'inline_translate' }) }),
      env,
      logger,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'budget_spent' });
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action.key).toMatch(/^inline-translate-budget:/);
  });

  it('answers translations over the internal route', async () => {
    const res = await handleInternalTranslate(
      new Request('https://p/internal/translate', { method: 'POST', body: JSON.stringify({ items: [{ id: 't', text: 'The night prayer' }], from: 'en', to: 'ar', provider: 'workers-ai', dailyBudgetUsd: 0.6, feature: 'inline_translate' }) }),
      env,
      logger,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ text: string }>; provider: string };
    expect(body.provider).toBe('fixture');
    expect(body.items[0]!.text).toMatch(/[؀-ۿ]/);
  });

  it('returns a bilingual title suggestion from the no-spend fixture', async () => {
    const run = jest.fn();
    const body = {
      items: [{ id: 'ar', text: 'نتناول اليوم شرح كتاب الزكاة' }, { id: 'en', text: '' }],
      from: 'und', to: 'en', provider: 'workers-ai', dailyBudgetUsd: 1, mode: 'title_suggestion',
    };
    const request = () => new Request('https://p/internal/translate', { method: 'POST', body: JSON.stringify(body) });
    const res = await handleInternalTranslate(request(), { ...env, AI: { run } }, logger);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      provider: 'fixture',
      items: [{ id: 'ar', text: 'شرح كتاب الزكاة' }, { id: 'en', text: 'Explanation of the Book of Zakah' }],
    });
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    expect((await handleInternalTranslate(request(), { ...env, AI: { run } }, logger)).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it('validates requests', () => {
    const ok = { items: [{ id: 't', text: 'x' }], from: 'en', to: 'ar', provider: 'workers-ai', dailyBudgetUsd: 1 };
    expect(parseInternalTranslate(ok)).not.toBeNull();
    expect(parseInternalTranslate({ ...ok, to: 'en' })).toBeNull();
    expect(parseInternalTranslate({ ...ok, items: Array.from({ length: 51 }, (_, i) => ({ id: `i${i}`, text: 'x' })) })).toBeNull();
    expect(parseInternalTranslate({ ...ok, items: [{ id: 't', text: 'x'.repeat(5001) }] })).toBeNull();
    expect(parseInternalTranslate({ ...ok, provider: 'openai' })).toBeNull();
  });
});

describe('title suggestions from captions', () => {
  const ar = 'شرح كتاب الزكاة';
  const en = 'Explanation of the Book of Zakah';
  const transcript = 'نتناول اليوم شرح كتاب الزكاة وأحكام زكاة الأموال';
  const pair = { ar, en };
  const runTitle = (run: jest.Mock, text = transcript) => handleInternalTranslate(new Request('https://p/internal/translate', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 'ar', text }, { id: 'en', text: '' }],
      from: 'und', to: 'en', provider: 'workers-ai', dailyBudgetUsd: 1, mode: 'title_suggestion',
    }),
  }), { ...env, TRANSLATION_PROVIDER: 'workers-ai', AI: { run } }, logger);

  async function expectPair(response: Response) {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ id: 'ar', text: ar }, { id: 'en', text: en }] });
  }

  it('reads fenced JSON with introductory text and unrelated braces', async () => {
    const run = jest.fn().mockResolvedValue({ response: 'Suggested titles {Arabic and English}:\n```JSON\n' + JSON.stringify(pair) + '\n```' });
    await expectPair(await runTitle(run));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    [ar, 'en', en],
    [JSON.stringify({ en }), 'ar', ar],
  ])('translates a single usable title (%s)', async (response, missing, translation) => {
    const run = jest.fn()
      .mockResolvedValueOnce({ response })
      .mockResolvedValueOnce({ response: JSON.stringify([{ id: missing, text: translation }]) });
    await expectPair(await runTitle(run));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('retries once with stricter instructions after a truncated completion', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ choices: [{ finish_reason: 'length', message: { content: '{"ar":"شرح كتاب' } }] })
      .mockResolvedValueOnce({ response: JSON.stringify(pair) });
    await expectPair(await runTitle(run));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![1].messages[0].content).toContain('Start with {');
    expect(logger.warn).toHaveBeenCalledWith('[Translate] Caption title attempt failed', expect.objectContaining({ reason: 'output_truncated', attempt: 1 }));
  });

  it.each([
    ['unparseable', 'I cannot provide a title for this transcript.'],
    ['validation:missing', '{}'],
    ['validation:empty', '{"ar":"   ","en":""}'],
    ['validation:wrong_language', '{"ar":"A lecture on zakah","en":"شرح كتاب الزكاة"}'],
    ['validation:too_short', '{"ar":"ز","en":"Z"}'],
    ['validation:too_long', JSON.stringify({ ar: 'ز'.repeat(161), en: 'Z'.repeat(161) })],
    ['validation:placeholder', '{"ar":"بدون عنوان","en":"Untitled"}'],
    ['validation:register', '{"ar":"فيديو عن أحكام الزكاة","en":"Untitled"}'],
    ['validation:quran', '{"ar":"قل هو الله أحد ۞","en":"Untitled"}'],
    ['validation:characters', '{"ar":"{شرح الزكاة}","en":"<Zakah>"}'],
  ])('logs %s and returns an actionable error after two unusable answers', async (reason, response) => {
    const run = jest.fn().mockResolvedValue({ response });
    const result = await runTitle(run);
    expect(result.status).toBe(422);
    expect(await result.json()).toEqual({ error: 'title_suggestion_unusable' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith('[Translate] Caption title attempt failed', {
      reason, srcLen: transcript.length, outLen: response.length, model: expect.any(String), attempt: 2,
    });
  });

  it.each([
    ['{Quran quotation} ⟦Q1⟧', 'empty_captions', 409, 'captions_no_speech'],
    ['', 'empty_captions', 409, 'captions_unavailable'],
    ['نعم', 'short_captions', 409, 'captions_no_speech'],
    ['أ'.repeat(3001), 'too_long', 400, 'invalid_excerpt'],
  ])('rejects unsuitable captions before AI (%#)', async (text, reason, status, error) => {
    const run = jest.fn();
    const result = await runTitle(run, text);
    expect(result.status).toBe(status);
    expect(await result.json()).toEqual({ error });
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('[Translate] Caption title attempt failed', expect.objectContaining({ reason, outLen: 0, model: expect.any(String), attempt: 0 }));
  });

  it('tries stricter generation after an invalid fallback translation', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ response: { ar } })
      .mockResolvedValueOnce({ response: '[{"id":"en","text":"Untitled"}]' })
      .mockResolvedValueOnce({ response: { ar, en } });
    await expectPair(await runTitle(run));
    expect(run).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith('[Translate] Caption title attempt failed', expect.objectContaining({
      reason: 'fallback_validation:placeholder', attempt: 1,
    }));
  });

  it('treats an AI binding error as transient and excludes its message from logs', async () => {
    const run = jest.fn().mockRejectedValue(new Error(transcript));
    const result = await runTitle(run);
    expect(result.status).toBe(502);
    expect(await result.json()).toEqual({ error: 'translation_failed' });
    expect(logger.warn).toHaveBeenCalledWith('[Translate] Caption title attempt failed', {
      reason: 'provider_error', srcLen: transcript.length, outLen: 0, model: expect.any(String), attempt: 1,
    });
  });
});

describe('viewer-side titles queue', () => {
  const payload = { videoId: 'v1', lang: 'ar', from: 'en', sourceHash: 'a'.repeat(64), title: 'The night prayer', description: 'A talk about the night prayer', dailyBudgetUsd: 0.6, requestedAt: '2026-11-14T00:00:00.000Z' };
  const message = (p: unknown = payload, attempts = 1) => ({ body: { id: 'm', type: MessageType.MetadataTranslate, payload: p }, attempts, ack: jest.fn(), retry: jest.fn() });

  it('translates title and description and writes them back to api-videos', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const VIDEOS = { fetch: jest.fn(async (_u: RequestInfo, init?: RequestInit) => (posted.push(JSON.parse(String(init?.body))), new Response('{}'))) };
    const m = message();
    await processMetadataTranslateMessages([m], { ...env, VIDEOS }, undefined, logger, { index: null });
    expect(m.ack).toHaveBeenCalled();
    expect(String(VIDEOS.fetch.mock.calls[0]![0])).toContain('/internal/captions/metadata-translations');
    expect(posted[0]).toMatchObject({ videoId: 'v1', lang: 'ar', sourceHash: 'a'.repeat(64), provider: 'fixture' });
    expect(String(posted[0]!.title)).toMatch(/[؀-ۿ]/);
  });

  it('retries with backoff, then flags the admin', async () => {
    const VIDEOS = { fetch: jest.fn(async () => new Response('{}', { status: 500 })) };
    const early = message(payload, 1);
    await processMetadataTranslateMessages([early], { ...env, VIDEOS }, undefined, logger, { index: null });
    expect(early.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    const last = message(payload, 4);
    await processMetadataTranslateMessages([last], { ...env, VIDEOS }, undefined, logger, { index: null });
    expect(last.ack).toHaveBeenCalled();
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action).toMatchObject({ key: 'metadata-translate:v1:ar', title: 'Viewer title translation failed' });
  });

  it('a spent budget leaves the original (no retry); bad payloads are dropped', async () => {
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    const VIDEOS = { fetch: jest.fn() };
    const m = message();
    await processMetadataTranslateMessages([m], { ...env, VIDEOS }, undefined, logger, { index: null });
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(VIDEOS.fetch).not.toHaveBeenCalled();
    const bad = message({ ...payload, sourceHash: 'x' });
    await processMetadataTranslateMessages([bad], { ...env, VIDEOS }, undefined, logger);
    expect(bad.ack).toHaveBeenCalled();
  });
});

describe('stage E2E titles: codes stay Latin in a correct Arabic answer (#2205)', () => {
  // The shape of the stage titles and descriptions the release E2E creates (apps/web/e2e/release/builders.ts)
  const title = 'E2E filler 46660168601-1-watch-page-w3 lq9z3w';
  const description = 'Created by 46660168601-1-watch-page-w3';
  const items = [{ id: 'title', text: title, quran: [] }, { id: 'description', text: description, quran: [] }];
  const aiAnswer = (answer: unknown) => ({ choices: [{ message: { content: JSON.stringify(answer) } }] });

  it('a correct Arabic translation that keeps the run tag and codes passes the script check', () => {
    const answer = [
      { id: 'title', text: 'حشو E2E 46660168601-1-watch-page-w3 lq9z3w' },
      { id: 'description', text: 'أنشأه 46660168601-1-watch-page-w3' },
    ];
    expect(checkTranslatedBatch(items, answer, 'ar')).toMatchObject({ ok: true });
  });

  it('an untranslated (English) answer still fails wrong_script', () => {
    expect(checkTranslatedBatch(items, [{ id: 'title', text: title }, { id: 'description', text: description }], 'ar')).toEqual({ ok: false, reason: 'wrong_script' });
    const sentence = [{ id: 't', text: 'A talk about the night prayer', quran: [] }];
    expect(checkTranslatedBatch(sentence, [{ id: 't', text: 'A talk about the night prayer' }], 'ar')).toEqual({ ok: false, reason: 'wrong_script' });
  });

  it('a code that the model invented (not in the source) still counts as Latin', () => {
    const one = [{ id: 't', text: 'Night prayer', quran: [] }];
    expect(checkTranslatedBatch(one, [{ id: 't', text: 'صلاة ABCDEFGH-1 IJKLMNOP-2' }], 'ar')).toEqual({ ok: false, reason: 'wrong_script' });
  });

  it('the viewer-title job translates such a title on its first try and flags nothing', async () => {
    const run = jest.fn(async () => aiAnswer([
      { id: 'title', text: 'حشو E2E 46660168601-1-watch-page-w3 lq9z3w' },
      { id: 'description', text: 'أنشأه 46660168601-1-watch-page-w3' },
    ]));
    const posted: Array<Record<string, unknown>> = [];
    const VIDEOS = { fetch: jest.fn(async (_u: RequestInfo, init?: RequestInit) => (posted.push(JSON.parse(String(init?.body))), new Response('{}'))) };
    const m = { body: { id: 'm', type: MessageType.MetadataTranslate, payload: { videoId: 'v2', lang: 'ar', from: 'en', sourceHash: 'b'.repeat(64), title, description, dailyBudgetUsd: 0.6, requestedAt: '2026-12-01T00:00:00.000Z' } }, attempts: 1, ack: jest.fn(), retry: jest.fn() };
    await processMetadataTranslateMessages([m], { ...env, VIDEOS, TRANSLATION_PROVIDER: 'workers-ai', AI: { run } } as never, undefined, logger, { index: null });
    expect(run).toHaveBeenCalledTimes(1);
    expect(m.retry).not.toHaveBeenCalled();
    expect(m.ack).toHaveBeenCalled();
    expect(posted[0]).toMatchObject({ title: 'حشو E2E 46660168601-1-watch-page-w3 lq9z3w', provider: 'workers-ai' });
  });

  it('a title of codes only is kept as written, with no model call', async () => {
    const translator = { provider: 'workers-ai' as const, translate: jest.fn() };
    const out = await translateWithBudget(env, { items: [{ id: 't', text: 'E2E lq9z3w-46660168601' }], from: 'en', to: 'ar', provider: 'workers-ai', dailyBudgetUsd: 1 }, logger, undefined, { translator, index: null });
    expect(translator.translate).not.toHaveBeenCalled();
    expect(out.items[0]!.text).toBe('E2E lq9z3w-46660168601');
  });

  it('the prompt asks the model to keep codes as written', () => {
    expect(translationSystemPrompt('en', 'ar')).toMatch(/IDs, codes, file names, URLs/);
  });
});

