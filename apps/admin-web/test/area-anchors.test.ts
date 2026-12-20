/**
 * Long settings pages became tabs, each ending at its one Save (owner 2026-12-20). Links made before that still land
 * on the right tab and section: `?focus=` (lib/area-access.ts, server) and `#hash` (AreaAnchorRedirect, browser).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SUB_PAGES } from '../src/components/shell/nav-model';
import { SETTINGS_REGISTRY } from '../src/lib/settings-relations';
import { CONNECTIONS_ANCHORS, areaAnchorRedirect, tabPathForAnchor } from '../src/lib/area-anchors';
import { DISCOVERY_ANCHORS } from '../src/app/(protected)/discovery/anchors';

const SPLIT = ['/platform-settings', '/discovery', '/live-streaming', '/social', '/status'] as const;

describe('old section links into the split areas', () => {
  it('every registered setting of a split area is on one of its tabs, and its old link opens that tab', () => {
    for (const area of SPLIT) {
      const tabs = SUB_PAGES[area]!.map((p) => p.href);
      for (const s of Object.values(SETTINGS_REGISTRY)) {
        if (s.route !== area && !s.route.startsWith(`${area}/`)) continue;
        assert.ok(tabs.includes(s.route), `${s.id}: ${s.route} is a tab of ${area}`);
        if (!s.anchor) continue;
        assert.equal(tabPathForAnchor(area, s.anchor), s.route, s.id);
        assert.equal(areaAnchorRedirect(area, s.anchor), s.route === area ? null : `${s.route}?focus=${s.anchor}#${s.anchor}`, s.id);
      }
    }
  });

  it('Platform settings: the sections that moved', () => {
    for (const [anchor, tab] of [['retention', 'retention'], ['youtube-import', 'integrations'], ['platform-credentials', 'credentials']]) {
      assert.equal(areaAnchorRedirect('/platform-settings', anchor), `/platform-settings/${tab}?focus=${anchor}#${anchor}`);
    }
  });

  it('Discovery: the old headings open their tabs; they are all tabs', () => {
    const tabs = SUB_PAGES['/discovery']!.map((p) => p.href);
    for (const [anchor, path] of Object.entries(DISCOVERY_ANCHORS)) {
      assert.ok(tabs.includes(path), path);
      assert.equal(areaAnchorRedirect('/discovery', anchor, '', DISCOVERY_ANCHORS), `${path}?focus=${anchor}#${anchor}`);
    }
  });

  it('Costs: the rates, once on Connections, open their own tab; the keys stay', () => {
    assert.equal(areaAnchorRedirect('/costs/connections', 'rates', '', CONNECTIONS_ANCHORS), '/costs/rates?focus=rates#rates');
    assert.equal(areaAnchorRedirect('/costs/connections', 'connection-bunny', '', CONNECTIONS_ANCHORS), null);
    assert.ok(SUB_PAGES['/costs']!.some((p) => p.href === CONNECTIONS_ANCHORS.rates));
  });

  it('keeps the other parameters, and stays for a section of the first tab, an unknown one or none', () => {
    assert.equal(areaAnchorRedirect('/platform-settings', 'retention', 'x=1&focus=retention'), '/platform-settings/retention?x=1&focus=retention#retention');
    assert.equal(areaAnchorRedirect('/platform-settings', 'nope'), null);
    assert.equal(areaAnchorRedirect('/platform-settings', null), null);
    assert.equal(areaAnchorRedirect('/platform-settings', 'constructor'), null);
  });
});
