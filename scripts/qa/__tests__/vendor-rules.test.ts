/**
 * Owner rule 2026-12-14: "dont block on vendor issues". Bunny's faults on the stage/QA library
 * (an encode started ~20 min late, an upload it keeps losing) skip as vendor-degraded and do not
 * block the release; our own bugs still do (apps/web/e2e/release/vendor-rules.ts, used by
 * encode.ts, builders.ts, provider-retry.ts and outcome-reporter.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	bunnyStillEncoding,
	classifyEncodeWait,
	classifyLostUploads,
	describeVendorNote,
	formatVendorNote,
	isBunnyLostUpload,
	parseVendorNote,
	releaseGate,
	troubleIsVendor,
	type BunnyProbe,
	type GateRow,
	type VendorNote,
} from '../../../apps/web/e2e/release/vendor-rules.ts';
import { decideAfterFailure, isVendorAnswer } from '../../../apps/web/e2e/release/provider-rules.ts';

const pollTimeout = new Error('expect.poll: Studio never marked the video ready\n\nTimeout: 600000ms exceeded while waiting');
const attemptTimeout = Object.assign(new Error('attempt 1 of "x": Timeout 1560000ms exceeded'), { name: 'TimeoutError' });
const assertion = new Error('expect(received).toBe(expected)\n\nExpected: "ready"\nReceived: "failed"');
const our500 = new Error('POST /api/videos/upload/complete: 500 {"error":"internal"}');
const probe = (status: string | undefined, live = true, progress = 0): BunnyProbe => ({ videoId: 'v1', live, status, progress });

describe('slow Bunny encodes', () => {
	it('a timeout while Bunny itself (live) still has the video queued or processing is the vendor', () => {
		assert.equal(classifyEncodeWait(pollTimeout, [probe('processing', true, 0)]), 'vendor');
		assert.equal(classifyEncodeWait(pollTimeout, [probe('uploading')]), 'vendor');
		assert.equal(classifyEncodeWait(attemptTimeout, [probe('processing', true, 40), { ...probe('processing'), videoId: 'v2' }]), 'vendor');
	});

	it('Bunny done (ready or failed) while we still waited is ours: our sync, our listing, or a real failure', () => {
		assert.equal(classifyEncodeWait(pollTimeout, [probe('ready', true, 100)]), 'ours');
		assert.equal(classifyEncodeWait(pollTimeout, [probe('failed')]), 'ours');
		assert.equal(classifyEncodeWait(pollTimeout, [probe('processing'), { ...probe('ready'), videoId: 'v2' }]), 'ours', 'one of several done is ours');
	});

	it('no live answer from Bunny (our records alone) proves nothing: ours', () => {
		assert.equal(classifyEncodeWait(pollTimeout, [probe('processing', false)]), 'ours');
		assert.equal(classifyEncodeWait(pollTimeout, [probe(undefined)]), 'ours');
		assert.equal(classifyEncodeWait(pollTimeout, []), 'ours', 'nothing probed (a video missing from the list)');
		assert.equal(bunnyStillEncoding(probe('deleted')), false);
	});

	it('anything but a timeout is ours, and so is any encoder but Bunny (R2 is first party)', () => {
		assert.equal(classifyEncodeWait(assertion, [probe('processing')]), 'ours');
		assert.equal(classifyEncodeWait(our500, [probe('processing')]), 'ours');
		assert.equal(classifyEncodeWait(pollTimeout, [probe('processing')], 'R2'), 'ours');
	});
});

describe('uploads Bunny loses', () => {
	it('only the proxy relaying Bunny\'s "Upload failed" 404/410 is Bunny losing the upload', () => {
		const lost = '{"error":"Upload failed","success":false,"code":"not_found"}';
		assert.equal(isBunnyLostUpload(404, lost), true);
		assert.equal(isBunnyLostUpload(410, lost), true);
		assert.equal(isBunnyLostUpload(404, '{"error":"Upload not found"}'), false, 'our own missing session');
		assert.equal(isBunnyLostUpload(503, '{"error":"Upload service lost the upload, retry","retryable":true}'), true, 'the proxy after its 3 creates (#2543)');
		assert.equal(isBunnyLostUpload(503, '{"error":"Upload failed, retry","retryable":true}'), false, 'any other 503 of the proxy is ours');
		assert.equal(isBunnyLostUpload(500, lost), false);
		assert.equal(isBunnyLostUpload(403, lost), false);
	});

	it('the page\'s upload timing out after Bunny lost it twice (the web client re-creates once) is the vendor', () => {
		assert.equal(classifyLostUploads(attemptTimeout, 2), 'vendor');
		assert.equal(classifyLostUploads(attemptTimeout, 1), 'ours', 'one loss: the re-created upload should have gone through');
		assert.equal(classifyLostUploads(attemptTimeout, 0), 'ours');
		assert.equal(classifyLostUploads(assertion, 3), 'ours', 'an assertion is ours whatever Bunny did');
	});
});

describe('provider trouble on both attempts', () => {
	it('is the vendor only when every event was Bunny\'s', () => {
		assert.equal(troubleIsVendor([{ vendor: true }, { vendor: true }]), true);
		assert.equal(troubleIsVendor([{ vendor: true }, { vendor: false }]), false, 'one slow answer of ours');
		assert.equal(troubleIsVendor([{}]), false);
		assert.equal(troubleIsVendor([]), false);
	});

	it('a lost upload is provider trouble: the attempt is retried, not failed', () => {
		assert.equal(decideAfterFailure(1, assertion, [{ at: 1, kind: 'lost-upload', detail: 'x', vendor: true }]), 'retry');
	});

	it('Bunny\'s hosts and the TUS proxy\'s 423 are the vendor; our gateway errors are ours', () => {
		assert.equal(isVendorAnswer('video.bunnycdn.com', '/tusupload', 503), true);
		assert.equal(isVendorAnswer('vz-abc.b-cdn.net', '/x/playlist.m3u8', 504), true);
		assert.equal(isVendorAnswer('videos.api.stage.alummahnow.net', '/api/videos/tus/abc', 423), true);
		assert.equal(isVendorAnswer('videos.api.stage.alummahnow.net', '/api/videos/tus/abc', 502), false);
		assert.equal(isVendorAnswer('stage.alummahnow.net', '/en', 504), false);
	});
});

describe('vendor notes', () => {
	const note: VendorNote = { provider: 'bunny', what: 'the video for audio tracks', kind: 'encode-slow', waitedS: 600, videos: [{ id: 'v1', status: 'processing', progress: 0 }] };

	it('round-trip through the annotation and read as one line', () => {
		assert.deepEqual(parseVendorNote(formatVendorNote(note)), note);
		assert.equal(describeVendorNote(note), 'the video for audio tracks: Bunny did not finish encoding after 600 s (video v1 processing 0%)');
		assert.equal(parseVendorNote('the processing clip (#929)'), null);
		assert.equal(parseVendorNote('bunny: {not json'), null);
		assert.equal(parseVendorNote(undefined), null);
	});
});

describe('the release gate (outcome-reporter.ts)', () => {
	const REQUIRED = ['media-delivery.spec.ts', 'audio-tracks.player.spec.ts'];
	const opts = { deployed: true, requireMedia: true, requiredSpecs: REQUIRED };
	const row = (file: string, outcome: string, extra: Partial<GateRow> = {}): GateRow => ({
		id: `[x] ${file}:1 › t`, file: `e2e/release/${file}:1`, outcome, skipReasons: [], encodeTimeout: false, vendorDegraded: [], ...extra,
	});
	const media = row('media-delivery.spec.ts', 'expected');
	const vendorAudio = row('audio-tracks.player.spec.ts', 'skipped', { vendorDegraded: ['the video for audio tracks: Bunny did not finish encoding after 600 s'] });

	it('today\'s failure: audio tracks skipped for Bunny no longer blocks, and is listed', () => {
		const gate = releaseGate([media, vendorAudio, row('processing.player.spec.ts', 'skipped', { vendorDegraded: ['x'] })], opts);
		assert.deepEqual(gate.errors, []);
		assert.equal(gate.vendor.length, 2);
		assert.equal(gate.mediaUnproven, false, 'media-delivery passed');
	});

	it('an unproven slow encode (encode-timeout) and a plain skip of a required spec still block', () => {
		const slow = row('processing.player.spec.ts', 'skipped', { encodeTimeout: true, skipReasons: ['the processing clip (#929)'] });
		assert.deepEqual(releaseGate([media, slow, row('audio-tracks.player.spec.ts', 'expected')], opts).errors, [`${slow.id}: the processing clip (#929)`]);
		const skippedAudio = row('audio-tracks.player.spec.ts', 'skipped');
		const errors = releaseGate([media, skippedAudio], opts).errors;
		assert.ok(errors.includes(`${skippedAudio.id}: required media test skipped`));
		assert.ok(errors.includes('audio-tracks.player.spec.ts: no passing result in the encode job'));
	});

	it('a failed or missing required spec blocks; a failed test is never vendor', () => {
		assert.deepEqual(releaseGate([media], opts).errors, ['audio-tracks.player.spec.ts: no passing result in the encode job']);
		const failedWithNote = row('audio-tracks.player.spec.ts', 'unexpected', { vendorDegraded: ['x'] });
		const gate = releaseGate([media, failedWithNote], opts);
		assert.deepEqual(gate.vendor, []);
		assert.deepEqual(gate.errors, ['audio-tracks.player.spec.ts: no passing result in the encode job']);
	});

	it('every required spec vendor-degraded: passes, flagged loudly as unproven', () => {
		const gate = releaseGate([row('media-delivery.spec.ts', 'skipped', { vendorDegraded: ['x'] }), vendorAudio], opts);
		assert.deepEqual(gate.errors, []);
		assert.equal(gate.mediaUnproven, true);
	});

	it('off QA/stage nothing blocks; a hand-filtered run needs no media pass', () => {
		assert.deepEqual(releaseGate([row('processing.player.spec.ts', 'skipped', { encodeTimeout: true })], { ...opts, deployed: false }).errors, []);
		assert.deepEqual(releaseGate([], { ...opts, requireMedia: false }).errors, []);
		assert.equal(releaseGate([], { ...opts, requireMedia: false }).mediaUnproven, false);
	});
});
