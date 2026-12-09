/**
 * Admin upload and platform limits (#2436): the 413 catalogue messages per problem, the edge rate limits a
 * setting may hold, the whole-request cap of a community upload, and too_long in the failure model.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
	API_ERROR_CATALOGUE,
	apiErrorMessage,
	AR_TRANSLATIONS,
	buildErrorEnvelope,
	COMMUNITY_REQUEST_MAX_BYTES,
	COMMUNITY_UPLOAD_LIMITS,
	COMMUNITY_UPLOAD_MB_RANGE,
	EDGE_RATE_LIMIT_CEILINGS,
	EN_TRANSLATIONS,
	explainTranscodeFailure,
	explainVideoFailure,
	normaliseEdgeRateLimits,
	rateLimitChoices,
	STUDIO_AR,
	STUDIO_EN,
	transcodeErrorReason,
	UPLOAD_ISSUE_CODES,
	VIDEO_FAILURE_REASONS,
} from '@al-ummah/shared-types';

const LATIN = /[A-Za-z]/;

describe('upload_too_large names the limit that was crossed', () => {
	const PROBLEMS = ['file_too_large', 'video_too_long', 'too_many_files'] as const;

	test('each problem has its own en and ar message, and Arabic has no Latin letters', () => {
		const seen = new Set<string>();
		for (const problem of PROBLEMS) {
			const en = apiErrorMessage('upload_too_large', 413, 'en', null, problem);
			const ar = apiErrorMessage('upload_too_large', 413, 'ar', null, problem);
			assert.ok(en && ar, problem);
			assert.doesNotMatch(ar, LATIN, problem);
			assert.ok(!seen.has(en), `${problem} has its own message`);
			seen.add(en);
		}
		assert.match(apiErrorMessage('upload_too_large', 413, 'en', null, 'video_too_long'), /longer than your plan allows/);
	});

	test('no problem, or one the catalogue does not know, reads the general message', () => {
		const general = API_ERROR_CATALOGUE.upload_too_large;
		assert.equal(apiErrorMessage('upload_too_large', 413, 'en'), general.en);
		assert.equal(apiErrorMessage('upload_too_large', 413, 'ar', null, 'nonsense'), general.ar);
		assert.equal(apiErrorMessage('upload_too_large', 413, 'en', null, 42), general.en);
	});

	test('the envelope passes the body’s problem through to the message', () => {
		const out = buildErrorEnvelope({ success: false, code: 'upload_too_large', problem: 'too_many_files', maxBatchFiles: 3 }, { status: 413, lang: 'ar' });
		assert.equal(out.message, apiErrorMessage('upload_too_large', 413, 'ar', null, 'too_many_files'));
		assert.equal(out.code, 'upload_too_large');
		assert.equal((out as Record<string, unknown>).problem, 'too_many_files');
	});

	test('file_too_large and payload_too_large are catalogue codes (community uploads)', () => {
		for (const code of ['file_too_large', 'payload_too_large']) {
			const entry = API_ERROR_CATALOGUE[code];
			assert.ok(entry, code);
			assert.equal(entry.action, 'none');
			assert.doesNotMatch(entry.ar, LATIN, code);
		}
		const out = buildErrorEnvelope({ success: false, code: 'file_too_large', fileName: 'a.jpg', maxBytes: 5 }, { status: 413, lang: 'en' });
		assert.equal(out.message, API_ERROR_CATALOGUE.file_too_large.en);
	});

	test('one Arabic spelling of the units in the catalogue', () => {
		for (const [code, entry] of Object.entries(API_ERROR_CATALOGUE)) {
			assert.doesNotMatch(entry.ar, /ميجابايت|جيجابايت/, code);
		}
	});
});

describe('edge rate limits a setting may hold', () => {
	test('a value at the ceiling is the code default: it is dropped, not stored', () => {
		const ceiling = EDGE_RATE_LIMIT_CEILINGS.COMMENT_LIMITER;
		assert.deepEqual(normaliseEdgeRateLimits({ COMMENT_LIMITER: ceiling }), {});
	});

	test('a lower value the binding can enforce stays; anything else is dropped', () => {
		const ceiling = EDGE_RATE_LIMIT_CEILINGS.SEARCH_LIMITER;
		const lower = rateLimitChoices(ceiling).find((v) => v < ceiling)!;
		assert.deepEqual(normaliseEdgeRateLimits({ SEARCH_LIMITER: lower }), { SEARCH_LIMITER: lower });
		assert.deepEqual(normaliseEdgeRateLimits({ SEARCH_LIMITER: ceiling + 1 }), {});
		assert.deepEqual(normaliseEdgeRateLimits({ SEARCH_LIMITER: lower - 0.5 }), {});
		assert.deepEqual(normaliseEdgeRateLimits({ SEARCH_LIMITER: String(lower) }), {});
		assert.deepEqual(normaliseEdgeRateLimits({ NOT_A_LIMITER: 1 }), {});
		assert.deepEqual(normaliseEdgeRateLimits(null), {});
	});
});

describe('community uploads: one request', () => {
	test('the whole-request cap is under the 100 MB a Worker accepts, and above the default images of a post', () => {
		assert.ok(COMMUNITY_REQUEST_MAX_BYTES < 100 * 1024 * 1024);
		assert.ok(COMMUNITY_REQUEST_MAX_BYTES >= 10 * COMMUNITY_UPLOAD_LIMITS.imageBytes);
		assert.ok(COMMUNITY_REQUEST_MAX_BYTES >= COMMUNITY_UPLOAD_MB_RANGE.max * 1024 * 1024, 'one file at the highest limit fits');
	});
});

describe('too_long in the failure model', () => {
	test('is an upload issue code, a failure reason and a transcode reason', () => {
		assert.ok((UPLOAD_ISSUE_CODES as readonly string[]).includes('too_long'));
		assert.ok((VIDEO_FAILURE_REASONS as readonly string[]).includes('too_long'));
		assert.equal(transcodeErrorReason('too_long: 7300 s, the plan allows 3600 s'), 'too_long');
	});

	test('the file is the cause, and the step is a shorter file', () => {
		const r2 = explainTranscodeFailure({ reason: 'too_long', source: null });
		assert.deepEqual(r2, { where: 'r2', reason: 'too_long', cause: 'file', step: 'send_shorter' });
		assert.deepEqual(explainTranscodeFailure({ reason: 'encode_failed', source: null }, 'too_long').reason, 'too_long');
		const bunny = explainVideoFailure({ issue: { kind: 'encode_failed', code: 'too_long' } } as never);
		assert.deepEqual(bunny, { where: 'bunny', reason: 'too_long', cause: 'file', step: 'send_shorter' });
	});

	test('creators read it in en and ar', () => {
		assert.ok(JSON.stringify(STUDIO_EN).includes('longer than your plan allows'));
		assert.ok(JSON.stringify(STUDIO_AR).includes('أطول مما تسمح به باقتك'));
	});
});

describe('upload limit copy (#1429)', () => {
	const creator = (t: unknown) => (t as { creator: Record<string, string> }).creator;

	test('tooManyFiles is an ICU plural in both languages, with every Arabic form', () => {
		assert.match(creator(EN_TRANSLATIONS).tooManyFiles, /\{max, plural, one \{# file\} other \{# files\}\}/);
		const ar = creator(AR_TRANSLATIONS).tooManyFiles;
		for (const form of ['zero', 'one', 'two', 'few', 'many', 'other']) assert.match(ar, new RegExp(`${form} \\{`), form);
	});

	test('sizes use one Arabic spelling', () => {
		assert.equal(creator(AR_TRANSLATIONS).sizeMb, '{count} ميغابايت');
		assert.equal(creator(AR_TRANSLATIONS).sizeGb, '{count} غيغابايت');
		assert.doesNotMatch(JSON.stringify(AR_TRANSLATIONS), /ميجابايت|جيجابايت/);
	});
});
