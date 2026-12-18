'use client';

import { useEffect } from 'react';
import { requestVersionReload } from '../../../web/src/components/version-update/reload-request';

export { requestVersionReload };

export function VersionReloadRequest() {
  useEffect(requestVersionReload, []);
  return null;
}
