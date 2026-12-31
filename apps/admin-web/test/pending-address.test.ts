/** A list's next change on top of one the server has not answered yet (lib/list/pending-address.ts) */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { endMove, filtersOf, forgetMove, noteMove, onTopOfMove, tabParams } from '../src/lib/list/pending-address';

const at = (address: string) => {
  const url = new URL(address, 'https://admin.example');
  (globalThis as { window?: unknown }).window = { location: { pathname: url.pathname, search: url.search } };
};
beforeEach(() => at('/users?tier=gold&page=3'));
afterEach(() => { forgetMove(); delete (globalThis as { window?: unknown }).window; });

test('with nothing under way an address stays as it is', () => {
  assert.equal(onTopOfMove('/users?tier=gold&sort=name', ['sort']), '/users?tier=gold&sort=name');
});

test('a filter removed by the move under way does not come back', () => {
  noteMove('/users?q=&tier=');
  assert.equal(onTopOfMove('/users?tier=gold&page=2&pageSize=50', ['pageSize', 'page']), '/users?pageSize=50');
});

test('a filter added by the move under way stays, and one changed back counts', () => {
  noteMove('/users?tier=gold&banned=yes');
  assert.equal(onTopOfMove('/users?tier=gold&sort=name', ['sort']), '/users?tier=gold&banned=yes&sort=name');
  assert.equal(onTopOfMove('/users?tier=gold&banned=', ['banned']), '/users?tier=gold');
});

test('two moves through the pages of the same list: the last one counts', () => {
  noteMove('/users?tier=gold&page=4');
  assert.equal(onTopOfMove('/users?tier=gold&page=2', ['page']), '/users?tier=gold&page=2');
});

test('another list, a page that has arrived and a second pager are left alone', () => {
  noteMove('/users?banned=yes');
  assert.equal(onTopOfMove('/channels?sort=name', ['sort']), '/channels?sort=name');
  at('/users?banned=yes');
  assert.equal(onTopOfMove('/users?sort=name', ['sort']), '/users?sort=name');
  noteMove('/users?banned=yes&itemsPageSize=50');
  assert.equal(onTopOfMove('/users?banned=yes&itemsPage=2', ['itemsPage']), '/users?banned=yes&itemsPageSize=50&itemsPage=2');
});

test('tabs decide what differs between them, and the order', () => {
  assert.deepEqual(tabParams(['/ai?type=post', '/ai?type=post&tab=all']), ['sort', 'tab']);
  assert.deepEqual(tabParams([]), ['sort']);
});

test('two addresses with the same filters', () => {
  assert.equal(filtersOf('/users?b=1&a=&page=2'), filtersOf('?b=1'));
  assert.notEqual(filtersOf('?b=1'), filtersOf('?b=2'));
});

test('a move that ended where it began is forgotten: the next change does not bring it back', () => {
  // Sent back to the same page, failed, or the filter that was already chosen: the address is still the old one
  const move = noteMove('/users?tier=gold&banned=yes');
  endMove(move);
  assert.equal(onTopOfMove('/users?tier=gold&sort=name', ['sort']), '/users?tier=gold&sort=name');
});

test('the end of an earlier move leaves the later one, which holds both changes', () => {
  const first = noteMove('/users?tier=gold&banned=yes');
  const second = noteMove(onTopOfMove('/users?tier=gold&sort=name', ['sort']));
  endMove(first);
  assert.equal(onTopOfMove('/users?tier=gold&pageSize=50', ['pageSize']), '/users?tier=gold&banned=yes&sort=name&pageSize=50');
  endMove(second);
  assert.equal(onTopOfMove('/users?tier=gold&pageSize=50', ['pageSize']), '/users?tier=gold&pageSize=50');
});
