'use client';

import { useSyncExternalStore } from 'react';
import { returnTo, type ReturnRule } from '@/lib/list/return-trail';

const noSubscribe = () => () => {};

/** `returnTo` for a component that renders the address: the server knows no trail and renders the list itself. */
export function useReturnTo(): (list: string, rule?: ReturnRule) => string {
  const inBrowser = useSyncExternalStore(noSubscribe, () => true, () => false);
  return inBrowser ? returnTo : (list) => list;
}
