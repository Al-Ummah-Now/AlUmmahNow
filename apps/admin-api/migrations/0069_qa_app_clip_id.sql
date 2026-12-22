-- QA's App Clip was renamed from net.alummahnow.viewer.clip.qa to net.alummahnow.viewer.qa.clip: Apple wants the
-- parent app's id as the prefix. A saved Mobile apps document keeps the id it was saved with, so the
-- association files would go on naming a clip no build has. Only that exact old id is replaced, and never when the
-- new one is already listed as an app; the change gets its audit row like any other. Production never used the old
-- id: nothing matches there. A second run finds nothing to change. Data only: no schema change.
-- Text functions, not JSON ones: a row that is not JSON must not fail the migration (it reads as the defaults).

INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at)
SELECT lower(hex(randomblob(16))), key, value,
  replace(value, '"appClipBundleId":"net.alummahnow.viewer.clip.qa"', '"appClipBundleId":"net.alummahnow.viewer.qa.clip"'),
  'system', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM site_settings
WHERE key = 'mobile_apps'
  AND instr(value, '"appClipBundleId":"net.alummahnow.viewer.clip.qa"') > 0
  AND instr(value, '"bundleId":"net.alummahnow.viewer.qa.clip"') = 0;

UPDATE site_settings
SET value = replace(value, '"appClipBundleId":"net.alummahnow.viewer.clip.qa"', '"appClipBundleId":"net.alummahnow.viewer.qa.clip"'),
  updated_by = 'system',
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'mobile_apps'
  AND instr(value, '"appClipBundleId":"net.alummahnow.viewer.clip.qa"') > 0
  AND instr(value, '"bundleId":"net.alummahnow.viewer.qa.clip"') = 0;
