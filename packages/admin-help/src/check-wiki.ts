/** Compare the admin's generated help inventory with the wiki's published, bilingual guide. */
import {
  ADMIN_HELP_APPS,
  ADMIN_HELP_USED_IDS,
  adminHelpDistUrl,
  checkHelpManifest,
  type AdminHelpManifest,
} from '../../shared-types/src/admin-help.ts';

for (const app of ADMIN_HELP_APPS) {
  const url = adminHelpDistUrl(app, 'manifest.json');
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Could not read ${app} help-dist (HTTP ${response.status})`);

  const manifest: unknown = await response.json();
  const problems = checkHelpManifest(manifest, app);
  if (problems.length) throw new Error(`Invalid ${app} help-dist manifest: ${problems.join('; ')}`);

  const { ids, commit } = manifest as AdminHelpManifest;
  const published = new Set(ids);
  const missing = ADMIN_HELP_USED_IDS[app]!.filter((id) => !published.has(id));
  if (missing.length) {
    for (const id of missing) console.error(`::error::${app} help ID missing from the published wiki: ${id}`);
    console.error('Merge the bilingual help entries in AlUmmahNowWiki and wait for help-dist to publish before merging the admin change.');
    process.exitCode = 1;
  } else {
    console.log(`${app}: all ${ADMIN_HELP_USED_IDS[app]!.length} help IDs are published in wiki ${commit}`);
  }
}
