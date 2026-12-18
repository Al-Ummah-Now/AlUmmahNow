'use client';

import { createContext, useContext } from 'react';
import type { NavAccess } from './nav-model';

/**
 * What the signed-in admin may open (the protected layout computes it from the role), for controls inside a page
 * that follow the same rules as the sidebar: the tab bar of a split area (PageTabs) shows only the tabs this admin
 * may open. Null outside the admin shell.
 */
export const NavAccessContext = createContext<NavAccess | null>(null);

export const useNavAccess = (): NavAccess | null => useContext(NavAccessContext);
