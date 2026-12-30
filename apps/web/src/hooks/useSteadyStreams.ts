'use client';

import { useSteady, type Steady } from './useSteady';

interface SteadyStreamsOptions {
  /** Nothing under the row is on the page yet: it may come at once */
  free?: boolean;
  /** Whose row it is, or what it was searched for */
  scope?: string;
}

export interface SteadyStreams<S> extends Omit<Steady<S[]>, 'waits'> {
  /** Streams whose row waits for its place to be out of view: for the end of a page that may be too short to scroll */
  late: S[];
}

const NONE: never[] = [];

/** Who is live as a row that comes and goes without moving the page under the person's finger (useSteady). */
export function useSteadyStreams<S>(streams: S[], options: SteadyStreamsOptions = {}): SteadyStreams<S> {
  const { waits, ...row } = useSteady(streams, { present: streams.length > 0, ...options });
  return { ...row, late: waits ? streams : NONE };
}
