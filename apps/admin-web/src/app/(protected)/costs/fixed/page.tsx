import { FixedCosts } from '../FixedCosts';
import { CostsLoadError, loadCosts } from '../frame';
import { RelatedSettings } from '@/components/settings';

export const dynamic = 'force-dynamic';

/** Costs › Fixed costs: the fixed and other costs (super admins add, edit and remove them). */
export default async function CostsFixedPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, now } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && (
        <>
          <FixedCosts items={d.fixed.items} mtd={d.fixed.mtd} projected={d.fixed.projected} canManage={d.canManage} now={now.getTime()} />
          <RelatedSettings settingId="costs-fixed" />
        </>
      )}
    </>
  );
}
