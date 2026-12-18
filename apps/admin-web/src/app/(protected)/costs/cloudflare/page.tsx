import { CloudflarePanel } from '../details';
import { CostsLoadError, loadCosts } from '../frame';

export const dynamic = 'force-dynamic';

/** Costs › Cloudflare: each meter at list price against what Cloudflare billed (COST-GAPS). */
export default async function CostsCloudflarePage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, t, f } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && <CloudflarePanel d={d} t={t} f={f} />}
    </>
  );
}
