/** Role names: the ones the sign-in server uses count, and no other spelling does. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { STAFF_ROLE_IDS, isAdmin, isModerator, isPlatformAdmin, isReviewer, isSeniorReviewer, isStaff, isSuperAdmin, normalizeRole, normalizeRoles } from '../src/roles.ts';

const CHECKS = { isSuperAdmin, isPlatformAdmin, isAdmin, isModerator, isStaff, isSeniorReviewer, isReviewer };

describe('role names', () => {
  it('reads the names the sign-in server uses, in any case', () => {
    for (const name of ['Super Admin', 'super-admin', 'super_admin', 'SUPER ADMIN']) {
      assert.equal(normalizeRole(name), 'super_admin', name);
      assert.ok(isSuperAdmin([name]) && isStaff([name]), name);
    }
    for (const [name, id] of [['Admin', 'admin'], ['Moderator', 'moderator'], ['Content Reviewer', 'content_reviewer'], ['Senior reviewer', 'senior_reviewer']] as const) {
      assert.equal(normalizeRole(name), id);
      assert.ok(isStaff([name]), name);
      assert.ok(!isSuperAdmin([name]), name);
    }
    assert.ok(isPlatformAdmin(['Platform Admin']));
  });

  const OTHER_NAMES: Record<string, string[]> = {
    'no separator': ['superadmin', 'SuperAdmin', 'SUPERADMIN', 'contentreviewer', 'SeniorReviewer', 'PlatformAdmin'],
    'another separator': ['super.admin', 'super/admin', 'super+admin', 'super:admin', 'super\u2010admin', 'super\u2011admin', 'super\u2013admin', 'super\u2212admin', 'super\uff3fadmin'],
    'look-alike letters': ['\u0430dmin', 'adm\u0456n', 'Super \u0410dmin', '\u0455uper admin', 'sup\u0435r_admin', 'adm\u0131n', 'adm\u0130n', '\uff41\uff44\uff4d\uff49\uff4e', '\u{1d41a}\u{1d41d}\u{1d426}\u{1d422}\u{1d427}', 'm\u043ederator', 'adm\u00edn', 'admi\u0301n', '\u017fuper admin'],
    'invisible characters': ['ad\u200bmin', 'admin\u200b', '\u200eadmin', 'admin\u200f', 'super\u200b admin', 'super\u2060admin', 'super_\u200dadmin', '\ufeffadmin', 'ad\u00admin', 'admin\u0000', '\u202eadmin'],
    'odd spaces': ['super\u00a0admin', 'super\u2003admin', 'super\u202fadmin', 'super\u3000admin', 'super\tadmin', 'super\nadmin', 'super  admin', 'super - admin', 'super _admin', ' admin', 'admin ', 'moderator\n', '\u00a0admin'],
    'more or less than the name': ['role_super_admin', 'super', 'admins', 'super admin 2', 'not admin', 'admin,moderator', 'staff', 'owner', ''],
  };
  for (const [what, names] of Object.entries(OTHER_NAMES)) {
    it(`does not take for staff: ${what}`, () => {
      for (const name of names) {
        for (const [check, holds] of Object.entries(CHECKS)) assert.equal(holds([name]), false, `${check}(${JSON.stringify(name)})`);
        assert.ok(!(STAFF_ROLE_IDS as readonly string[]).includes(normalizeRole(name)), JSON.stringify(name));
      }
      assert.equal(isStaff(names), false);
    });
  }

  it('takes a list of texts only', () => {
    for (const roles of [undefined, null, 'admin', { 0: 'admin', length: 1 }, [['admin']], [{ toString: () => 'admin' }], [null, 1]]) assert.equal(isStaff(roles), false);
    assert.equal(normalizeRole(['admin']), '');
    assert.deepEqual(normalizeRoles(['Super Admin', '', 4, 'Member']), ['super_admin', 'member']);
  });
});
