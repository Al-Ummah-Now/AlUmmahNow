/** The compass: declination against NOAA's published values, and headings turned to true north. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, renderHook } from '@testing-library/react';
import { turnBetween, useCompass } from '../compass';
import { magneticDeclination } from '../magnetic';

describe('magneticDeclination', () => {
  const { declination } = JSON.parse(readFileSync(join(__dirname, '../../../../../../docs/islamic-features/test-vectors.json'), 'utf8')) as {
    declination: { toleranceDegrees: number; values: Array<{ year: number; altitudeKm: number; latitude: number; longitude: number; declination: number }> };
  };

  it('matches all 100 of NOAA\'s test values for the World Magnetic Model 2025', () => {
    expect(declination.values).toHaveLength(100);
    for (const v of declination.values) {
      const off = Math.abs(turnBetween(magneticDeclination(v.latitude, v.longitude, v.year, v.altitudeKm), v.declination));
      expect({ ...v, close: off <= declination.toleranceDegrees }).toEqual({ ...v, close: true });
    }
  });

  it('reads a date as well as a year', () => {
    expect(magneticDeclination(30.06, 31.25, new Date('2027-01-01T00:00:00Z'))).toBeCloseTo(magneticDeclination(30.06, 31.25, 2027), 6);
  });
});

describe('useCompass', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const turn = (type: string, values: object) => act(() => { window.dispatchEvent(Object.assign(new Event(type), values)); });

  it('adds the declination to a magnetic heading, east and west', () => {
    const east = renderHook(() => useCompass(true, 4.8));
    const west = renderHook(() => useCompass(true, -12.5));
    turn('deviceorientationabsolute', { absolute: true, alpha: 350 });
    expect(east.result.current).toEqual({ status: 'live', heading: expect.closeTo(14.8, 6) });
    expect(west.result.current.heading).toBeCloseTo(357.5, 6);
  });

  it('reads iOS headings the same way, and asks to calibrate when they are poor', () => {
    const { result } = renderHook(() => useCompass(true, 5));
    turn('deviceorientation', { alpha: 10, webkitCompassHeading: 90, webkitCompassAccuracy: 40 });
    expect(result.current.status).toBe('low');
    expect(result.current.heading).toBeCloseTo(95, 6);
  });

  it('ignores a rotation that is not from north, and says there is no compass after a while', () => {
    const { result } = renderHook(() => useCompass(true, 0));
    turn('deviceorientation', { absolute: false, alpha: 10 });
    expect(result.current.status).toBe('starting');
    act(() => { jest.advanceTimersByTime(3000); });
    expect(result.current.status).toBe('none');
  });
});
