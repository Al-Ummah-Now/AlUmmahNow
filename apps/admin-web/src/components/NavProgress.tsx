'use client';

import { createPortal } from 'react-dom';

/**
 * The thin bar at the top of the window while a page is on its way (#1973): Next changes the URL and the chosen tab only
 * once the server has rendered the page, so on a slow connection a press looked dead. It fades in after a moment
 * (globals.css), so a quick move never flashes it.
 */
export function NavProgress() {
  return createPortal(<div aria-hidden="true" className="nav-progress" data-testid="nav-progress" />, document.body);
}
