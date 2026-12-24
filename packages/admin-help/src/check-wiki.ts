/** Compare the admin's generated help inventory with the wiki's published, bilingual guide. */
import {
  ADMIN_HELP_APPS,
  ADMIN_HELP_USED_IDS,
  adminHelpDistUrl,
  checkHelpManifest,
  type AdminHelpManifest,
} from '../../shared-types/src/admin-help.ts';

/** GitHub's file host answers 429 or 5xx, or not at all, now and then: asked again twice. Any other answer is final. */
async function read(url: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch((error: unknown) => {
      if (attempt === 3) throw error;
      return null;
    });
    if (response && ((response.status !== 429 && response.status < 500) || attempt === 3)) return response;
    await new Promise((done) => setTimeout(done, attempt * 5_000));
  }
}

for (const app of ADMIN_HELP_APPS) {
  const response = await read(adminHelpDistUrl(app, 'manifest.json'));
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
