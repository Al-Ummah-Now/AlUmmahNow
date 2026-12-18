/**
 * Access to the tabs of a split area (nav-model SUB_PAGES) on the server. The area's layout shows its tab bar only
 * when the admin may open one of its tabs; each tab page then checks its own tab, so a link to a tab the admin may
 * not open lands on their first open tab of that area instead of an error.
 */
import { redirect } from 'next/navigation';
import { getAdminSession } from '@/lib/auth';
import { navAccessFor } from '@/lib/nav-access-for';
import { SUB_PAGES, visibleSubPages, type NavAccess, type SubPage } from '@/components/shell/nav-model';

/** The signed-in admin's access and the tabs of `area` they may open, in order. */
export async function areaTabs(area: string): Promise<{ access: NavAccess; tabs: SubPage[] }> {
  const session = await getAdminSession();
  const access = navAccessFor(session?.user.role);
  return { access, tabs: visibleSubPages(area, access) };
}

/**
 * In a tab's page: the admin's access when they may open tab `id` of `area`. Otherwise it redirects to their first
 * open tab of the area, or returns null when they may open none (the layout then says so, and the page renders nothing).
 */
export async function requireTab(area: string, id: string): Promise<NavAccess | null> {
  if (!SUB_PAGES[area]?.some((p) => p.id === id)) throw new Error(`[area-access] Unknown tab ${area} › ${id}`);
  const { access, tabs } = await areaTabs(area);
  if (tabs.some((p) => p.id === id)) return access;
  if (tabs[0]) redirect(tabs[0].href);
  return null;
}
