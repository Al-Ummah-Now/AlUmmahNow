import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { shareCardFolder, shareCardId } from '../src/share-card.ts';

test('a share card is found by the id and folder it was stored under', async () => {
  const url = 'https://images.alummahnow.net/covers/صورة.jpg?width=1280';
  const id = Buffer.from(url).toString('base64url');
  assert.equal(shareCardId(url), id);
  // Cards already stored are under this: a change here leaves them behind
  assert.equal(await shareCardFolder('i', id), `i/${createHash('sha256').update(`i:${id}`).digest('hex').slice(0, 24)}/`);
});
