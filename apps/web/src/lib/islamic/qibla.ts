/**
 * Qibla (wiki E21 §3): the great-circle bearing from the chosen city to the Kaaba, clockwise from
 * true north, computed on the device. It is neither a prayer time nor a Hijri date, so the
 * "no local computation" rule (E21-D2) does not apply to it.
 */
const KAABA = { lat: 21.4225, lon: 39.8262 };
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function qiblaBearing(lat: number, lon: number): number {
  const φ1 = rad(lat);
  const φ2 = rad(KAABA.lat);
  const Δλ = rad(KAABA.lon - lon);
  const y = Math.sin(Δλ);
  const x = Math.cos(φ1) * Math.tan(φ2) - Math.sin(φ1) * Math.cos(Δλ);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
