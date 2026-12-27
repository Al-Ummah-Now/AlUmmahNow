import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { containerKind, noVideoStreamError, sourceChanged, SourceFacts, streamFacts } from '../container/source-facts.mjs';

const head = (s: string) => Buffer.from(s.padEnd(16, '.'), 'latin1');

test('containerKind reads the first bytes', () => {
	assert.equal(containerKind(head('\0\0\0\x20ftypM4A ')), 'mp4');
	assert.equal(containerKind(head('\x1a\x45\xdf\xa3')), 'matroska');
	assert.equal(containerKind(head('RIFF\0\0\0\0WAVE')), 'wav');
	assert.equal(containerKind(head('ID3\x04')), 'mp3_aac');
	assert.equal(containerKind(Buffer.alloc(16)), 'zeros');
	assert.equal(containerKind(head('<html>')), 'unknown');
	assert.equal(containerKind(Buffer.alloc(3)), 'too_short');
});

test('streamFacts tells a cover picture from a video and keeps no tags', () => {
	const facts = streamFacts({
		streams: [{ codec_type: 'audio', codec_name: 'aac', tags: { title: 'private' } }, { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }, { codec_type: 'data' }],
		format: { format_name: 'mov,mp4,m4a', duration: '812.4', filename: '/work/private.mp4', tags: { title: 'private' } },
	});
	assert.deepEqual(facts, { format: 'mov,mp4,m4a', streams: [{ kind: 'audio', codec: 'aac' }, { kind: 'cover', codec: 'mjpeg' }, { kind: 'other', codec: 'unknown' }], durationSeconds: 812 });
	assert.deepEqual(streamFacts({}), { streams: [] });
});

test('SourceFacts hashes the whole file and measures zeros at both ends, whatever the chunk sizes', () => {
	const MB = 1024 * 1024;
	const file = Buffer.concat([Buffer.alloc(MB, 7), Buffer.alloc(MB / 2, 7), Buffer.alloc(MB / 2), Buffer.alloc(MB / 2, 7)]);
	const sha256 = createHash('sha256').update(file).digest('hex');
	for (const size of [file.length, 3 * MB, 64 * 1024, 700_001]) {
		const f = new SourceFacts();
		for (let i = 0; i < file.length; i += size) f.update(file.subarray(i, i + size));
		assert.deepEqual(f.finish(file.length), { bytes: file.length, container: 'unknown', zeroStartPercent: 0, zeroEndPercent: 50, sha256 }, `chunks of ${size}`);
	}
});

test('only our kept original is compared with the importer\'s hash', () => {
	assert.equal(sourceChanged('a', 'original', 'a'), false);
	assert.equal(sourceChanged('a', 'original', 'b'), true);
	assert.equal(sourceChanged(undefined, 'original', 'b'), false);
	assert.equal(sourceChanged('a', 'play_720p.mp4', 'b'), false);
	assert.equal(sourceChanged('a', undefined, 'b'), false);
	const server = readFileSync(new URL('../container/server.mjs', import.meta.url), 'utf8');
	assert.match(server, /if \(job\.sha256 \|\| !remote\.uploadId\) await sourceReading;/);
	assert.match(server, /if \(job\.sha256 && sourceChanged\(job\.sha256, sourceFile, sourceFacts\.sha256\)\) throw Object\.assign\(new Error\('source_changed'\), \{ fatal: true \}\);[^;]*;\s*const tDownload/);
});

test('a failed job reports what the probe saw', () => {
	const server = readFileSync(new URL('../container/server.mjs', import.meta.url), 'utf8');
	assert.match(server, /probedStreams = streamFacts\(json\);\s*if \(sourceFacts\) sourceFacts = \{ \.\.\.sourceFacts, \.\.\.probedStreams \};\s*const v =/);
	assert.match(server, /\.\.\.\(sourceFacts \? \{ sourceFacts \} : \{\}\)/);
	assert.match(server, /remoteReadFailed\?\.\(\)/);
});

test('noVideoStreamError only fails fatally when ffprobe confirms audio-only streams on non-zeroed bytes', () => {
	const healthyAudio = { container: 'mp4', zeroStartPercent: 0, zeroEndPercent: 0 };
	const audioOnlyErr = noVideoStreamError({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }, healthyAudio);
	assert.equal(audioOnlyErr.message, 'no_video_stream');
	assert.equal((audioOnlyErr as Error & { fatal?: boolean }).fatal, true);

	// Partial / empty probe or half-written zeros remain retryable rather than failing on attempt 1.
	assert.equal((noVideoStreamError({ streams: [] }, healthyAudio) as Error & { fatal?: boolean }).fatal, false);
	assert.equal((noVideoStreamError({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }, { container: 'zeros', zeroStartPercent: 100, zeroEndPercent: 0 }) as Error & { fatal?: boolean }).fatal, false);
	assert.equal((noVideoStreamError({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }, { container: 'mp4', zeroStartPercent: 0, zeroEndPercent: 60 }) as Error & { fatal?: boolean }).fatal, false);
});
