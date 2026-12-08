// Shorts suggestions (AUN-SHORTS-SUGGEST §6): a video's audio profile from one audio-only FFmpeg pass.
// astats prints the RMS of every 100 ms, ebur128 the momentary loudness, silencedetect the pauses, all
// on stderr; this module turns those lines into shared-types AudioProfile. Pure (tested in
// test/audio-profile.test.ts); server.mjs runs FFmpeg and uploads the JSON.

/** 100 ms of 16 kHz mono: astats resets on every frame, so each RMS line is one tenth of a second. */
export const PROFILE_RATE = 16_000;
export const FRAME_SECONDS = 0.1;
/** The first silencedetect floor; a quiet recording is re-derived from its own levels (speechFloor). */
export const SILENCE_DB = -35;
export const MIN_PAUSE_SECONDS = 0.35;
/** Two pauses closer than this are one (a click or a breath in the middle of a pause). */
export const PAUSE_MERGE_SECONDS = 0.15;
export const LUFS_FLOOR = -70;
export const RMS_FLOOR = -90;
/** A second is emphasis when its loudness is this many robust deviations above the minute around it. */
export const PEAK_Z = 2;
export const PEAK_WINDOW_SECONDS = 60;
export const MAX_PEAKS = 300;

const round1 = (n) => Math.round(n * 10) / 10;
const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * FFmpeg arguments for the profile pass. `inputs` is one URL or file, or several (the review's
 * audio chunks, in order) read as one stream through a concat list written to `list`.
 * @param {{ inputs: string[], list?: string }} o
 * @returns {string[]}
 */
export function audioProfileArgs(o) {
	if (o.inputs.length > 1 && !o.list) throw new Error('several inputs need a concat list');
	const input = o.inputs.length > 1
		? ['-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file,http,tcp', '-i', String(o.list)]
		: ['-i', o.inputs[0]];
	const filters = [
		`aresample=${PROFILE_RATE}`,
		'aformat=sample_fmts=fltp:channel_layouts=mono',
		`asetnsamples=n=${PROFILE_RATE * FRAME_SECONDS}:p=0`,
		'astats=metadata=1:reset=1:measure_overall=RMS_level:measure_perchannel=none',
		'ametadata=mode=print:key=lavfi.astats.Overall.RMS_level',
		'ebur128=metadata=1:framelog=quiet',
		'ametadata=mode=print:key=lavfi.r128.M',
		`silencedetect=noise=${SILENCE_DB}dB:d=${MIN_PAUSE_SECONDS}`,
	].join(',');
	return ['-hide_banner', '-nostdin', '-nostats', '-xerror', '-v', 'info', ...input, '-map', 'a:0', '-vn', '-sn', '-dn', '-af', filters, '-f', 'null', '-'];
}

/** The ffconcat list for several chunk URLs (they come from the Worker, but are quoted all the same). */
export function concatList(urls) {
	return ['ffconcat version 1.0', ...urls.map((url) => {
		if (/['\n\r]/.test(url)) throw new Error('bad input url');
		return `file '${url}'`;
	})].join('\n') + '\n';
}

const level = (value) => (/^-?inf$/i.test(value) || value === 'nan' ? -Infinity : Number(value));

/**
 * Reads FFmpeg's stderr line by line (an hour is ~150 k lines, so nothing but the numbers is kept).
 * `result()` gives the 100 ms RMS frames, the momentary loudness samples and silencedetect's pauses.
 */
export function createProfileCollector() {
	const times = new Map();
	const rms = [];
	const lufs = [];
	/** @type {{ start: number, end: number }[]} */
	const silences = [];
	/** @type {number | null} */
	let open = null;
	return {
		line(text) {
			// FFmpeg 7+ logs [Parsed_silencedetect_7 @ 0x...], while FFmpeg 6.x (Ubuntu/container) logs [silencedetect @ 0x...]
			const tag = /^\[([A-Za-z0-9_]+) @ [^\]]+\]\s*(.*)$/.exec(text);
			if (!tag) return;
			const [, filter, rest] = tag;
			const frame = /\bpts_time:\s*(-?[0-9.]+)/.exec(rest);
			if (frame) {
				times.set(filter, Number(frame[1]));
				return;
			}
			let m = /^lavfi\.astats\.Overall\.RMS_level=(\S+)/.exec(rest);
			if (m) {
				rms.push({ t: times.get(filter) ?? rms.length * FRAME_SECONDS, db: level(m[1]) });
				return;
			}
			m = /^lavfi\.r128\.M=(\S+)/.exec(rest);
			if (m) {
				lufs.push({ t: times.get(filter) ?? 0, db: level(m[1]) });
				return;
			}
			m = /\bsilence_start:\s*(-?[0-9.]+)/.exec(rest);
			if (m) {
				open = Math.max(0, Number(m[1]));
				return;
			}
			m = /\bsilence_end:\s*([0-9.]+)/.exec(rest);
			if (m) {
				silences.push({ start: open ?? 0, end: Number(m[1]) });
				open = null;
			}
		},
		result() {
			return { rms, lufs, silences, openSilence: open };
		},
	};
}

/** One value per whole second: the energy mean of the samples in it (dB in, dB out), floored. */
export function perSecond(samples, durationSec, floor) {
	const seconds = Math.max(0, Math.ceil(durationSec - 1e-6));
	const sum = new Float64Array(seconds);
	const count = new Uint32Array(seconds);
	for (const { t, db } of samples) {
		const i = Math.min(seconds - 1, Math.floor(t + 1e-6));
		if (i < 0) continue;
		count[i]++;
		if (db > floor) sum[i] += 10 ** (db / 10);
	}
	return Array.from(sum, (energy, i) => {
		if (!count[i] || energy <= 0) return floor;
		return round1(Math.max(floor, 10 * Math.log10(energy / count[i])));
	});
}

function percentile(values, p) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** The pause level of this recording: 20th percentile of the per-second RMS, minus 6 dB, within [-90, -20]. */
export function speechFloor(rmsPerSec) {
	const heard = rmsPerSec.filter((db) => db > RMS_FLOOR);
	const p20 = percentile(heard, 0.2);
	return p20 === null ? RMS_FLOOR : round1(Math.min(-20, Math.max(RMS_FLOOR, p20 - 6)));
}

/**
 * Pauses as the suggester uses them: the open one at the end closed at the duration, clamped to the
 * audio, near ones merged, short ones dropped, snapped to the millisecond.
 * @param {{ start: number, end: number }[]} raw
 * @param {number} durationSec
 * @param {{ openStart?: number | null, minSec?: number, mergeSec?: number }} [o]
 */
export function normalizePauses(raw, durationSec, { openStart = null, minSec = MIN_PAUSE_SECONDS, mergeSec = PAUSE_MERGE_SECONDS } = {}) {
	const spans = raw.map(({ start, end }) => ({ start, end }));
	if (openStart !== null && openStart !== undefined) spans.push({ start: openStart, end: durationSec });
	const clamped = spans
		.map(({ start, end }) => ({ start: Math.max(0, Math.min(durationSec, start)), end: Math.max(0, Math.min(durationSec, end)) }))
		.filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
		.sort((a, b) => a.start - b.start);
	const merged = [];
	for (const span of clamped) {
		const last = merged.at(-1);
		if (last && span.start - last.end <= mergeSec) last.end = Math.max(last.end, span.end);
		else merged.push({ ...span });
	}
	return merged
		.filter(({ start, end }) => end - start >= minSec - 1e-9)
		.map(({ start, end }) => ({ startSec: round3(start), endSec: round3(end), durationSec: round3(end - start) }));
}

/** Pauses from the 100 ms RMS frames below `thresholdDb` (a quiet recording's own floor). */
export function rmsPauses(frames, thresholdDb, durationSec) {
	const raw = [];
	let start = null;
	for (const { t, db } of frames) {
		if (db < thresholdDb) {
			if (start === null) start = t;
		} else if (start !== null) {
			raw.push({ start, end: t });
			start = null;
		}
	}
	return normalizePauses(raw, durationSec, { openStart: start });
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Emphasis: runs of speech seconds whose loudness z-score, against the median and MAD of the speech
 * seconds in the ±30 s around them, is at least PEAK_Z. Runs one second apart are one peak.
 * @param {number[]} loudness per second (LUFS)
 * @param {boolean[]} speech whether each second is speech (not a pause, not silence)
 */
export function findPeaks(loudness, speech, { z: minZ = PEAK_Z, windowSec = PEAK_WINDOW_SECONDS, max = MAX_PEAKS } = {}) {
	const half = Math.floor(windowSec / 2);
	const scores = loudness.map((db, i) => {
		if (!speech[i] || db <= LUFS_FLOOR) return null;
		const around = [];
		for (let j = Math.max(0, i - half); j <= Math.min(loudness.length - 1, i + half); j++) if (speech[j] && loudness[j] > LUFS_FLOOR) around.push(loudness[j]);
		if (around.length < 5) return null;
		const med = median(around);
		const mad = median(around.map((v) => Math.abs(v - med)));
		// A flat minute (a steady recitation) has a MAD near 0: at least 1.5 dB of spread is assumed
		return (db - med) / Math.max(1.5, 1.4826 * mad);
	});
	const peaks = [];
	for (let i = 0; i < scores.length; i++) {
		if (scores[i] === null || scores[i] < minZ) continue;
		const last = peaks.at(-1);
		if (last && i - last.endSec <= 1) {
			last.endSec = i + 1;
			last.zScore = Math.max(last.zScore, scores[i]);
			last.peakDb = Math.max(last.peakDb, loudness[i]);
		} else {
			peaks.push({ startSec: i, endSec: i + 1, zScore: scores[i], peakDb: loudness[i] });
		}
	}
	const kept = peaks.length > max ? [...peaks].sort((a, b) => b.zScore - a.zScore).slice(0, max).sort((a, b) => a.startSec - b.startSec) : peaks;
	return kept.map((p) => ({ ...p, zScore: Math.round(p.zScore * 100) / 100, peakDb: round1(p.peakDb) }));
}

/** How long the audio is: the end of its last 100 ms frame (or what the caller probed, when longer). */
export function profileDuration(collected, probedSec = 0) {
	const last = collected.rms.at(-1);
	const fromFrames = last ? last.t + FRAME_SECONDS : 0;
	return round3(Math.max(fromFrames, Number(probedSec) || 0));
}

/**
 * shared-types AudioProfile from the collected stderr numbers.
 * @param {{ collected: ReturnType<ReturnType<typeof createProfileCollector>['result']>, videoId: string, rev: string, source: 'review' | 'original', durationSec?: number, now: string }} o
 */
export function buildAudioProfile({ collected, videoId, rev, source, durationSec, now }) {
	const duration = durationSec ?? profileDuration(collected);
	const loudnessPerSec = perSecond(collected.lufs, duration, LUFS_FLOOR);
	const rmsDbPerSec = perSecond(collected.rms, duration, RMS_FLOOR);
	const speechFloorDb = speechFloor(rmsDbPerSec);
	let pauses = normalizePauses(collected.silences, duration, { openStart: collected.openSilence });
	const paused = pauses.reduce((total, p) => total + p.durationSec, 0);
	// A quiet recording (a mosque PA, a phone at the back) has even its speech under -35 dB:
	// require the upper speech level (p80) to sit below SILENCE_DB too so a normal-level recording
	// with long real pauses and a low noise floor never has its pauses erased.
	const speechTopDb = percentile(rmsDbPerSec.filter((db) => db > RMS_FLOOR), 0.8);
	if (duration > 0 && paused / duration > 0.5 && speechTopDb !== null && speechTopDb < SILENCE_DB && speechFloorDb < SILENCE_DB && rmsDbPerSec.some((db) => db > speechFloorDb + 3)) {
		pauses = rmsPauses(collected.rms, speechFloorDb, duration);
	}
	const speech = rmsDbPerSec.map((db, i) => db > speechFloorDb && !pauses.some((p) => p.startSec <= i && p.endSec >= i + 1));
	const spoken = loudnessPerSec.filter((db, i) => speech[i] && db > LUFS_FLOOR);
	return {
		v: 1,
		videoId,
		rev,
		source,
		durationSec: duration,
		loudnessPerSec,
		rmsDbPerSec,
		speechFloorDb,
		pauses,
		peaks: findPeaks(loudnessPerSec, speech),
		stats: {
			medianLufs: spoken.length ? round1(median(spoken)) : LUFS_FLOOR,
			speechRatio: loudnessPerSec.length ? Math.round((speech.filter(Boolean).length / loudnessPerSec.length) * 1000) / 1000 : 0,
		},
		createdAt: now,
	};
}
