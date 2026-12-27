/** What an encode takes of the container's disk, and when its output does not stay there (container/disk.mjs). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { diskNeeds, outputRolls } from '../container/disk.mjs';
import { ladderFor } from '../container/ladder.mjs';

const GB = 1e9;
const rungs = ladderFor({ width: 1920, height: 1080 });
const hours = (h: number) => ({ durationSeconds: h * 3600, hasAudio: true });
/** What is free in a container (20 GB) beside its image, and beside the largest source that is downloaded */
const FREE = 17 * GB;
const FREE_WITH_SOURCE = FREE - 5 * 1024 ** 3;

describe('the disk an encode takes', () => {
	it('kept on the disk it grows with the length; rolling, 24 hours at the bitrate caps fit with room to spare', () => {
		assert.ok(diskNeeds(hours(10), rungs).local > 40 * GB);
		const day = diskNeeds(hours(24), rungs, { review: true });
		assert.ok(day.rolling < 3 * GB, `${day.rolling}`);
		assert.ok(day.mp4 < 10.5 * GB && day.mp4 < FREE * 0.65, `${day.mp4}`);
	});

	it('a video that surely fits stays on the disk; one that might not, or does not say its length, rolls', () => {
		assert.equal(outputRolls(hours(0.5), rungs, FREE), false);
		assert.equal(outputRolls(hours(1), rungs, FREE), false);
		assert.equal(outputRolls(hours(3), rungs, FREE), true);
		assert.equal(outputRolls(hours(1.5), rungs, FREE), false);
		assert.equal(outputRolls(hours(1.5), rungs, FREE_WITH_SOURCE), true);
		assert.equal(outputRolls({ durationSeconds: 0, hasAudio: true }, rungs, FREE), true);
		assert.equal(outputRolls(hours(24), rungs, FREE_WITH_SOURCE, { review: true }), true);
	});

	it('refuses, in words, what not even that fits', () => {
		assert.throws(() => outputRolls(hours(24), rungs, 1 * GB), (e: Error & { fatal?: boolean }) => e.fatal === true && /^disk_too_small: encoding this video needs \d\.\d GB of disk and 1\.0 GB is free$/.test(e.message));
	});
});
