'use client';

/**
 * The phone's heading for the Qibla compass (wiki E21 §4 21.1), read on the device only while the
 * compass is open. iOS gives a heading and its accuracy; other browsers give an absolute rotation
 * around the vertical axis. A phone whose sensor never answers is told so, with the number instead.
 *
 * Both readings are from magnetic north (WebKit's `webkitCompassHeading`, Android's rotation vector),
 * while the Qibla angle is from true north: the city's declination (magnetic.ts) is added.
 */
import { useEffect, useRef, useState } from 'react';

/** No reading after this long: the device has no compass */
const NO_SENSOR_MS = 2_500;
/** Worse than this many degrees (or negative: uncalibrated) asks for the figure eight */
const LOW_ACCURACY = 25;
/** Share of each new reading that is taken, so the dial does not shake */
const SMOOTHING = 0.3;

export type CompassStatus = 'starting' | 'live' | 'low' | 'none';
export interface CompassReading {
  status: CompassStatus;
  /** Degrees clockwise from true north, 0–360; null until a reading arrives */
  heading: number | null;
}

type OrientationEvent = DeviceOrientationEvent & { webkitCompassHeading?: number; webkitCompassAccuracy?: number };

const norm = (d: number) => ((d % 360) + 360) % 360;

/** The shortest turn from `from` to `to`: positive is clockwise (right), −180 < d ≤ 180 */
export function turnBetween(from: number, to: number): number {
  const d = norm(to - from);
  return d > 180 ? d - 360 : d;
}

/** Degrees clockwise from magnetic north */
function headingOf(e: OrientationEvent): number | null {
  const screenAngle = window.screen?.orientation?.angle ?? 0;
  if (typeof e.webkitCompassHeading === 'number') return norm(e.webkitCompassHeading + screenAngle);
  if (e.absolute && e.alpha !== null) return norm(360 - e.alpha + screenAngle);
  return null;
}

export function useCompass(enabled: boolean, declination: number): CompassReading {
  const [reading, setReading] = useState<CompassReading>({ status: 'starting', heading: null });
  const last = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;
    last.current = null;
    setReading({ status: 'starting', heading: null });
    const noSensor = window.setTimeout(() => setReading((r) => (r.heading === null ? { status: 'none', heading: null } : r)), NO_SENSOR_MS);
    const onReading = (event: Event) => {
      const e = event as OrientationEvent;
      const magnetic = headingOf(e);
      if (magnetic === null) return;
      const raw = norm(magnetic + declination);
      const heading = last.current === null ? raw : norm(last.current + turnBetween(last.current, raw) * SMOOTHING);
      last.current = heading;
      const accuracy = e.webkitCompassAccuracy;
      const low = typeof accuracy === 'number' && (accuracy < 0 || accuracy > LOW_ACCURACY);
      setReading({ status: low ? 'low' : 'live', heading });
    };
    window.addEventListener('deviceorientationabsolute', onReading);
    window.addEventListener('deviceorientation', onReading);
    return () => {
      window.clearTimeout(noSensor);
      window.removeEventListener('deviceorientationabsolute', onReading);
      window.removeEventListener('deviceorientation', onReading);
    };
  }, [enabled, declination]);

  return reading;
}

/** Asks for motion access where the browser needs it (iOS, from a tap); false when refused */
export async function askForCompass(): Promise<boolean> {
  const Orientation = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } }).DeviceOrientationEvent;
  if (!Orientation?.requestPermission) return true;
  try {
    return (await Orientation.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}
