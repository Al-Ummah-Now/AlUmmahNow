/**
 * No route that answers with a video or a recording may forget its credited channels (AUN-958, R11): every GET in
 * openapi/v1.json whose answer has the shape of one, or no shape at all, is either carried by lib/credits.ts or
 * named here with the reason it is not. A new route fails this test until someone decides.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { carriesCredits } from '../src/lib/credits';

const NOT_CARRIED: Record<string, string> = {
	'/api/channels/{id}/deleted-videos': 'the trash of the channel itself: credits are hidden until a restore',
	'/api/channels/{id}/playlists': 'playlists, not videos',
	'/api/playlists': 'playlists, not videos',
	'/api/playlists/{id}/items': 'the owner arranging a playlist: titles only',
	'/api/duplicates/groups/{groupId}': 'the channel comparing its own uploads',
	'/api/duplicates/trash': 'the channel comparing its own uploads',
	'/api/studio/projects/{videoId}/shorts': 'a job of the video’s own team',
	'/api/studio/projects/{videoId}/shorts/{extractId}': 'a job of the video’s own team',
	'/api/studio/projects/{videoId}/sources/{sourceId}': 'a source file in the editor',
	'/api/channels/{id}/analytics/top-content': 'figures of the channel’s own videos (R22)',
	'/api/search/suggestions': 'one line of text for each video',
	'/api/live-streams/{id}/ingest': 'encoder settings',
	'/api/live-streams/{id}/state': 'the clock of a stream on air: no title, no channel',
	'/api/videos/{videoId}/subtitles': 'caption tracks',
	'/api/app-config': 'not videos',
	'/api/channels/{channelId}/sections': 'how the page is laid out: the videos come with /populated',
	'/api/channels/{channelId}/sections/{sectionId}': 'how the page is laid out: the videos come with /populated',
	'/api/channels/{id}/design': 'colours and pictures',
	'/api/channels/{id}/design/draft': 'colours and pictures',
	'/api/channels/{id}/design/images': 'colours and pictures',
	'/api/channels/{id}/design/jobs/{jobId}': 'colours and pictures',
	'/api/channels/{id}/tabs': 'which tabs a channel has',
	'/api/community/channels/{channelId}/cards': 'pictures made for posts',
	'/api/community/channels/{channelId}/cards/jobs/{jobId}': 'pictures made for posts',
	'/api/community/channels/{channelId}/posts': 'posts',
	'/api/community/channels/{channelId}/posts/{postId}': 'posts',
	'/api/community/channels/{channelId}/posts/{postId}/comments': 'comments',
	'/api/community/channels/{channelId}/posts/{postId}/comments/{commentId}/replies': 'comments',
	'/api/i18n/translations/{locale}': 'not videos',
	'/api/prayer-times': 'not videos',
	'/api/upload-defaults': 'not videos',
	'/api/upload-defaults/{id}': 'not videos',
};

function* shapes(node: unknown): Generator<Set<string>> {
	if (Array.isArray(node)) for (const child of node) yield* shapes(child);
	else if (node && typeof node === 'object') {
		const { properties } = node as { properties?: object };
		if (properties) yield new Set(Object.keys(properties));
		for (const child of Object.values(node)) yield* shapes(child);
	}
}

describe('routes that answer with videos', () => {
	const { paths } = JSON.parse(readFileSync(new URL('../openapi/v1.json', import.meta.url), 'utf8')) as { paths: Record<string, { get?: { responses: Record<string, { content?: Record<string, unknown> }> } }> };
	const candidates = Object.entries(paths).flatMap(([path, { get }]) => {
		const json = get?.responses['200']?.content?.['application/json'];
		if (!json) return [];
		const all = [...shapes(json)];
		const video = all.some((s) => s.has('channelId') && (s.has('title') || s.has('videoTitle')));
		const open = !all.length || JSON.stringify(json).includes('{}');
		return video || open ? [path.replace('/api/v1/', '/api/')] : [];
	});

	it('each carries its credited channels, or is named with the reason', () => {
		const forgotten = candidates.filter((path) => !carriesCredits('GET', path.replace(/\{[^}]+\}/g, 'x')) && !NOT_CARRIED[path]);
		assert.deepEqual(forgotten, []);
	});

	it('the reasons name routes that exist and are not carried', () => {
		assert.deepEqual(Object.keys(NOT_CARRIED).filter((path) => !candidates.includes(path) || carriesCredits('GET', path.replace(/\{[^}]+\}/g, 'x'))), []);
	});

	it('the two that only the code knows: a playlist’s queue and the saved lists', () => {
		for (const path of ['/api/playlists/p/queue', '/api/library/liked', '/api/library/watch-later', '/api/v1/videos/v/', '/api/channels/c/sections/populated']) assert.equal(carriesCredits('GET', path), true, path);
		assert.equal(carriesCredits('PUT', '/api/videos/v'), true, 'a save answers with the video as it is now');
		assert.equal(carriesCredits('PUT', '/api/videos/v/collaborators'), false);
	});
});
