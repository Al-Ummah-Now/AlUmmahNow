import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { editCollaborators, type SavedCollaborator } from '../src/collaborations.ts';

const row = (id: string, state: SavedCollaborator['state'] = 'accepted', analytics = false): SavedCollaborator => ({ channel: { id }, state, analytics });
const rows = [row('a', 'accepted', true), row('b', 'waiting'), row('c'), row('old', 'declined'), row('gone', 'withdrawn', true)];
const ids = (r: ReturnType<typeof editCollaborators>) => ('missing' in r ? r : r.collaborators.map((c) => c.channelId + (c.analytics ? '+' : '')));

describe('one change to a video’s collaborators, as the list a Save sends', () => {
  it('invites after the ones there, each once; closed rows are not sent and can be asked again', () => {
    assert.deepEqual(ids(editCollaborators(rows, { action: 'invite', channelIds: ['d', 'a', 'd', 'old'] })), ['a+', 'b', 'c', 'd', 'old']);
    assert.deepEqual(ids(editCollaborators([], { action: 'invite', channelIds: ['d'], analytics: true })), ['d+']);
  });
  it('removes one, shares analytics with one, and orders: the ones not named keep their order after', () => {
    assert.deepEqual(ids(editCollaborators(rows, { action: 'remove', channelId: 'b' })), ['a+', 'c']);
    assert.deepEqual(ids(editCollaborators(rows, { action: 'share_analytics', channelId: 'c', analytics: true })), ['a+', 'b', 'c+']);
    assert.deepEqual(ids(editCollaborators(rows, { action: 'share_analytics', channelId: 'a', analytics: false })), ['a', 'b', 'c']);
    assert.deepEqual(ids(editCollaborators(rows, { action: 'order', channelIds: ['c', 'c'] })), ['c', 'a+', 'b']);
  });
  it('says which channel holds no place', () => {
    assert.deepEqual(editCollaborators(rows, { action: 'remove', channelId: 'old' }), { missing: 'old' });
    assert.deepEqual(editCollaborators(rows, { action: 'order', channelIds: ['a', 'x'] }), { missing: 'x' });
  });
});
