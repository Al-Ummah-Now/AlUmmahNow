/** One stored ad (migration 0207): an invented advertiser, on Home and the video page, from now on. */
export const adId = (n: number) => `adc_${n.toString(16).padStart(32, '0')}`;

export const storedAd = (db: D1Database, { n, ...over }: { n: number } & Record<string, unknown>) => {
	const row = {
		id: adId(n), name: 'dalw.example', link_url: 'https://www.dalw.example/wells', image_key: `/ads/${n.toString(16).padStart(32, '0')}.jpg`, video_key: null,
		on_home: 1, on_watch: 1, starts_at: null, ends_at: null, priority: 2, enabled: 1, created_by: 'usr_a', created_at: '2026-12-01T05:00:00.000Z', updated_at: '2026-12-01T05:00:00.000Z', ...over,
	};
	return db.prepare(`INSERT INTO ads (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
};
