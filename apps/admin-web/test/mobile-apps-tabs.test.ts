/**
 * Mobile apps page tabs (owner 2026-12-15: "split that page into tabs"): the tab in the URL, old section links
 * landing on the right tab, the unsaved/problem marks, and the jump to the tab with the first problem on save.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MobileAppsSettingsSchema, type MobileAppsSettings } from '@al-ummah/shared-types';
import {
  MOBILE_APPS_TABS,
  MOBILE_APPS_TAB_ANCHORS,
  changedTabs,
  errorTabToShow,
  tabForAnchor,
  tabFromLocation,
  tabHref,
  tabOfProblem,
  tabsWithProblems,
} from '../src/app/(protected)/mobile-apps/tabs';
import { SETTINGS_REGISTRY, getRelatedSettings, type SettingId } from '../src/lib/settings-relations';
import { settingHref } from '../src/components/settings/anchor';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

const FORM = readFileSync(join(__dirname, '../src/app/(protected)/mobile-apps/MobileAppsForm.tsx'), 'utf8');

describe('mobile apps tab in the URL', () => {
  it('opens Apple with no tab, and the named tab with ?tab=', () => {
    assert.equal(tabFromLocation(''), 'apple');
    for (const tab of MOBILE_APPS_TABS) assert.equal(tabFromLocation(`?tab=${tab}`), tab);
  });

  it('ignores an unknown tab', () => {
    assert.equal(tabFromLocation('?tab=nope'), 'apple');
    assert.equal(tabFromLocation('?tab=%3Cscript%3E'), 'apple');
  });

  it('opens the tab holding the section an older ?focus= or #hash link names', () => {
    assert.equal(tabFromLocation('?focus=mobile-apps-android'), 'android');
    assert.equal(tabFromLocation('', '#mobile-apps-enforce'), 'attestation');
    assert.equal(tabFromLocation('', '#mobile-apps-apple'), 'apple');
    assert.equal(tabFromLocation('', '#something-else'), 'apple');
    // ?tab= wins over the anchor
    assert.equal(tabFromLocation('?tab=history&focus=mobile-apps-android', '#mobile-apps-android'), 'history');
  });

  it('builds tab links that keep other parameters and drop the section focus', () => {
    assert.equal(tabHref('/mobile-apps', '', 'android'), '/mobile-apps?tab=android');
    assert.equal(tabHref('/mobile-apps', '?tab=android', 'apple'), '/mobile-apps');
    assert.equal(tabHref('/mobile-apps', '?tab=apple&focus=mobile-apps-apple', 'files'), '/mobile-apps?tab=files');
    assert.equal(tabHref('/mobile-apps', '?x=1&tab=files', 'history'), '/mobile-apps?x=1&tab=history');
  });

  it('round-trips every tab through its link', () => {
    for (const tab of MOBILE_APPS_TABS) {
      const href = tabHref('/mobile-apps', '?focus=mobile-apps-enforce', tab);
      assert.equal(tabFromLocation(new URL(href, 'https://admin.invalid').search), tab);
    }
  });
});

describe('related settings links land on the right tab (both ways)', () => {
  const ids = (Object.keys(SETTINGS_REGISTRY) as SettingId[]).filter((id) => SETTINGS_REGISTRY[id].route === '/mobile-apps');

  it('every Mobile apps setting is held by a tab', () => {
    assert.ok(ids.length >= 3);
    for (const id of ids) assert.ok(tabForAnchor(SETTINGS_REGISTRY[id].anchor), `${id} has no tab`);
  });

  it('a link to a section opens its tab, with and without the hash (sign-in redirect)', () => {
    for (const id of ids) {
      const tab = tabForAnchor(SETTINGS_REGISTRY[id].anchor);
      const url = new URL(settingHref(id), 'https://admin.invalid');
      assert.equal(tabFromLocation(url.search, url.hash), tab, `${id}: link opens its tab`);
      assert.equal(tabFromLocation(url.search, ''), tab, `${id}: link without its hash opens its tab`);
    }
  });

  it('related settings on other pages link here, and these sections link back', () => {
    for (const id of ids) {
      const related = getRelatedSettings(id);
      assert.ok(related.length > 0, `${id} has related settings`);
      for (const rel of related) {
        const back = getRelatedSettings(rel.target.id).map((r) => r.target.id);
        assert.ok(back.includes(id), `${rel.target.id} links back to ${id}`);
        // A link from here to another Mobile apps section opens that section's tab
        if (rel.target.route === '/mobile-apps') {
          const url = new URL(settingHref(rel.target.id), 'https://admin.invalid');
          assert.equal(tabFromLocation(url.search, url.hash), tabForAnchor(rel.target.anchor));
        }
      }
    }
  });

  it("each section's anchor is rendered only in its own tab", () => {
    for (const [tab, anchor] of Object.entries(MOBILE_APPS_TAB_ANCHORS)) {
      const block = FORM.split(`{tab === '${tab}' && (`)[1]?.split(`{tab === '`)[0] ?? '';
      assert.ok(block.includes(`settingAnchorId('${anchor}')`), `${anchor} is inside the ${tab} tab`);
    }
  });
});

const VALID: MobileAppsSettings = {
  apple: { teamId: 'ABCDE12345', apps: [{ role: 'viewer', bundleId: 'net.alummahnow.viewer' }], appClipBundleId: '', appAttest: { enabled: false, environment: 'production' } },
  android: { apps: [{ role: 'viewer', packageName: 'net.alummahnow.app', sha256Fingerprints: [] }], playIntegrity: { enabled: false, cloudProjectNumber: '' } },
  attestation: { enforceClientIds: [] },
};

const problemPaths = (s: MobileAppsSettings) => {
  const parsed = MobileAppsSettingsSchema.safeParse(s);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path.join('.'));
};

describe('unsaved and problem marks', () => {
  it('marks the tabs whose part of the settings changed', () => {
    assert.deepEqual(changedTabs(VALID, VALID), []);
    assert.deepEqual(changedTabs(VALID, { ...VALID, attestation: { enforceClientIds: ['viewer-ios'] } }), ['attestation']);
    assert.deepEqual(
      changedTabs(VALID, { ...VALID, apple: { ...VALID.apple, teamId: 'ZZZZZ12345' }, android: { ...VALID.android, apps: [] } }),
      ['apple', 'android'],
    );
  });

  it('puts each problem on the tab of its field', () => {
    assert.equal(tabOfProblem('apple.teamId'), 'apple');
    assert.equal(tabOfProblem('apple.appAttest.enabled'), 'apple');
    assert.equal(tabOfProblem('android.apps.0.sha256Fingerprints.1'), 'android');
    assert.equal(tabOfProblem('android.playIntegrity.cloudProjectNumber'), 'android');
    assert.equal(tabOfProblem('attestation.enforceClientIds.0'), 'attestation');
    assert.deepEqual(tabsWithProblems(['android.apps', 'apple.teamId', 'android.x']), ['apple', 'android']);
  });

  it('the schema problems of a real bad draft map to their tabs', () => {
    assert.deepEqual(problemPaths(VALID), []);
    const bad: MobileAppsSettings = {
      ...VALID,
      android: { ...VALID.android, apps: [{ role: 'viewer', packageName: 'net.alummahnow.app', sha256Fingerprints: ['nope'] }] },
    };
    assert.deepEqual(tabsWithProblems(problemPaths(bad)), ['android']);
  });
});

describe('save with problems jumps to the first problem tab', () => {
  it('stays on the current tab when it has a problem', () => {
    assert.equal(errorTabToShow('android', ['apple.teamId', 'android.apps.0.packageName']), 'android');
  });

  it('goes to the first tab with a problem from a tab without one', () => {
    assert.equal(errorTabToShow('files', ['android.apps.0.packageName', 'apple.teamId']), 'apple');
    assert.equal(errorTabToShow('history', ['attestation.enforceClientIds.0']), 'attestation');
    assert.equal(errorTabToShow('apple', ['android.playIntegrity.enabled']), 'android');
  });

  it('stays put with no problems', () => {
    assert.equal(errorTabToShow('files', []), null);
  });

  it('the form calls it on a blocked save', () => {
    assert.match(FORM, /errorTabToShow\(tab, problems\.keys\(\)\)/);
  });
});

describe('tab labels (en + ar)', () => {
  const keys = ['tabsLabel', 'tabApple', 'tabAndroid', 'tabAttestation', 'tabFiles', 'tabHistory', 'tabUnsaved', 'tabProblem'] as const;
  it('every tab label exists in both languages, Arabic without ASCII digits or a Latin comma', () => {
    for (const key of keys) {
      assert.ok(String(en.mobileApps[key]).trim(), `en ${key}`);
      const value = String(ar.mobileApps[key]);
      assert.ok(value.trim(), `ar ${key}`);
      assert.doesNotMatch(value, /[0-9,]/, `ar ${key}`);
    }
  });

  it('Arabic names the platforms in Arabic («آبل», «أندرويد»); only product names (Apple Developer, App Attest) stay Latin', () => {
    const items = (ar as unknown as { relatedSettings: { items: Record<string, string> } }).relatedSettings.items;
    const strings = {
      tabApple: ar.mobileApps.tabApple,
      tabAndroid: ar.mobileApps.tabAndroid,
      appleTitle: ar.mobileApps.appleTitle,
      androidTitle: ar.mobileApps.androidTitle,
      teamId: ar.mobileApps.teamId,
      filesHint: ar.mobileApps.filesHint,
      relatedApple: items.mobileAppsApple,
      relatedAndroid: items.mobileAppsAndroid,
    };
    for (const [key, value] of Object.entries(strings)) {
      assert.doesNotMatch(String(value), /Apple(?! Developer)|Android/, `ar ${key}`);
    }
    assert.match(String(ar.mobileApps.tabApple), /آبل/);
    assert.match(String(ar.mobileApps.tabAndroid), /أندرويد/);
  });

  it('the files hint no longer points "above" (the values are on other tabs)', () => {
    assert.doesNotMatch(String(en.mobileApps.filesHint), /above/);
    assert.doesNotMatch(String(ar.mobileApps.filesHint), /أعلاه/);
  });
});
