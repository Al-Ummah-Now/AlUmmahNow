/**
 * Magnetic declination: how far a compass needle points from true north, positive to the east. Worked
 * out on the device from the World Magnetic Model 2025 (NOAA/NCEI and the British Geological Survey,
 * public domain), at sea level. The model is made for 2025 to the end of 2029; its successor's
 * coefficients replace this table then.
 */

/** g, h (nT) and their yearly change, for degree 1 order 0, degree 1 order 1, degree 2 order 0, … */
const EPOCH = 2025;
const DEGREE = 12;
const WMM2025: ReadonlyArray<readonly [number, number, number, number]> = [
  [-29351.8, 0, 12, 0],
  [-1410.8, 4545.4, 9.7, -21.5],
  [-2556.6, 0, -11.6, 0],
  [2951.1, -3133.6, -5.2, -27.7],
  [1649.3, -815.1, -8, -12.1],
  [1361, 0, -1.3, 0],
  [-2404.1, -56.6, -4.2, 4],
  [1243.8, 237.5, 0.4, -0.3],
  [453.6, -549.5, -15.6, -4.1],
  [895, 0, -1.6, 0],
  [799.5, 278.6, -2.4, -1.1],
  [55.7, -133.9, -6, 4.1],
  [-281.1, 212, 5.6, 1.6],
  [12.1, -375.6, -7, -4.4],
  [-233.2, 0, 0.6, 0],
  [368.9, 45.4, 1.4, -0.5],
  [187.2, 220.2, 0, 2.2],
  [-138.7, -122.9, 0.6, 0.4],
  [-142, 43, 2.2, 1.7],
  [20.9, 106.1, 0.9, 1.9],
  [64.4, 0, -0.2, 0],
  [63.8, -18.4, -0.4, 0.3],
  [76.9, 16.8, 0.9, -1.6],
  [-115.7, 48.8, 1.2, -0.4],
  [-40.9, -59.8, -0.9, 0.9],
  [14.9, 10.9, 0.3, 0.7],
  [-60.7, 72.7, 0.9, 0.9],
  [79.5, 0, 0, 0],
  [-77, -48.9, -0.1, 0.6],
  [-8.8, -14.4, -0.1, 0.5],
  [59.3, -1, 0.5, -0.8],
  [15.8, 23.4, -0.1, 0],
  [2.5, -7.4, -0.8, -1],
  [-11.1, -25.1, -0.8, 0.6],
  [14.2, -2.3, 0.8, -0.2],
  [23.2, 0, -0.1, 0],
  [10.8, 7.1, 0.2, -0.2],
  [-17.5, -12.6, 0, 0.5],
  [2, 11.4, 0.5, -0.4],
  [-21.7, -9.7, -0.1, 0.4],
  [16.9, 12.7, 0.3, -0.5],
  [15, 0.7, 0.2, -0.6],
  [-16.8, -5.2, 0, 0.3],
  [0.9, 3.9, 0.2, 0.2],
  [4.6, 0, 0, 0],
  [7.8, -24.8, -0.1, -0.3],
  [3, 12.2, 0.1, 0.3],
  [-0.2, 8.3, 0.3, -0.3],
  [-2.5, -3.3, -0.3, 0.3],
  [-13.1, -5.2, 0, 0.2],
  [2.4, 7.2, 0.3, -0.1],
  [8.6, -0.6, -0.1, -0.2],
  [-8.7, 0.8, 0.1, 0.4],
  [-12.9, 10, -0.1, 0.1],
  [-1.3, 0, 0.1, 0],
  [-6.4, 3.3, 0, 0],
  [0.2, 0, 0.1, 0],
  [2, 2.4, 0.1, -0.2],
  [-1, 5.3, 0, 0.1],
  [-0.6, -9.1, -0.3, -0.1],
  [-0.9, 0.4, 0, 0.1],
  [1.5, -4.2, -0.1, 0],
  [0.9, -3.8, -0.1, -0.1],
  [-2.7, 0.9, 0, 0.2],
  [-3.9, -9.1, 0, 0],
  [2.9, 0, 0, 0],
  [-1.5, 0, 0, 0],
  [-2.5, 2.9, 0, 0.1],
  [2.4, -0.6, 0, 0],
  [-0.6, 0.2, 0, 0.1],
  [-0.1, 0.5, -0.1, 0],
  [-0.6, -0.3, 0, 0],
  [-0.1, -1.2, 0, 0.1],
  [1.1, -1.7, -0.1, 0],
  [-1, -2.9, -0.1, 0],
  [-0.2, -1.8, -0.1, 0],
  [2.6, -2.3, -0.1, 0],
  [-2, 0, 0, 0],
  [-0.2, -1.3, 0, 0],
  [0.3, 0.7, 0, 0],
  [1.2, 1, 0, -0.1],
  [-1.3, -1.4, 0, 0.1],
  [0.6, 0, 0, 0],
  [0.6, 0.6, 0.1, 0],
  [0.5, -0.1, 0, 0],
  [-0.1, 0.8, 0, 0],
  [-0.4, 0.1, 0, 0],
  [-0.2, -1, -0.1, 0],
  [-1.3, 0.1, 0, 0],
  [-0.7, 0.2, -0.1, -0.1],
];

/** Geomagnetic reference radius and the WGS 84 ellipsoid, km */
const RADIUS = 6371.2;
const A = 6378.137;
const E2 = 0.00669437999014;

const rad = (d: number) => (d * Math.PI) / 180;

function decimalYear(date: Date): number {
  const year = date.getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  return year + (date.getTime() - start) / (Date.UTC(year + 1, 0, 1) - start);
}

/** Degrees to add to a compass reading to get the direction from true north */
export function magneticDeclination(latitude: number, longitude: number, when: Date | number, altitudeKm = 0): number {
  const years = (typeof when === 'number' ? when : decimalYear(when)) - EPOCH;
  const φ = rad(latitude);
  const λ = rad(longitude);

  // Geodetic to geocentric
  const n = A / Math.sqrt(1 - E2 * Math.sin(φ) ** 2);
  const p = (n + altitudeKm) * Math.cos(φ);
  const z = (n * (1 - E2) + altitudeKm) * Math.sin(φ);
  const r = Math.hypot(p, z);
  const sin = z / r;
  // Kept off the pole itself, where east and north have no meaning
  const cos = Math.max(p / r, 1e-10);

  // Schmidt semi-normalised Legendre functions of sin(latitude), and their change with latitude
  const P: number[][] = [[1]];
  const dP: number[][] = [[0]];
  let north = 0;
  let east = 0;
  let down = 0;
  let row = 0;
  for (let l = 1; l <= DEGREE; l++) {
    P[l] = [];
    dP[l] = [];
    const scale = (RADIUS / r) ** (l + 2);
    for (let m = 0; m <= l; m++) {
      if (m === l) {
        const k = l === 1 ? 1 : Math.sqrt((2 * l - 1) / (2 * l));
        P[l][m] = k * cos * P[l - 1][m - 1];
        dP[l][m] = k * (cos * dP[l - 1][m - 1] - sin * P[l - 1][m - 1]);
      } else {
        const k = Math.sqrt(l * l - m * m);
        const back = Math.sqrt((l - 1) ** 2 - m * m);
        const before = m <= l - 2 ? P[l - 2][m] : 0;
        const dBefore = m <= l - 2 ? dP[l - 2][m] : 0;
        P[l][m] = ((2 * l - 1) * sin * P[l - 1][m] - back * before) / k;
        dP[l][m] = ((2 * l - 1) * (sin * dP[l - 1][m] + cos * P[l - 1][m]) - back * dBefore) / k;
      }
      const [g0, h0, dg, dh] = WMM2025[row++];
      const g = g0 + years * dg;
      const h = h0 + years * dh;
      const along = g * Math.cos(m * λ) + h * Math.sin(m * λ);
      north -= scale * along * dP[l][m];
      east += (scale * m * (g * Math.sin(m * λ) - h * Math.cos(m * λ)) * P[l][m]) / cos;
      down -= scale * (l + 1) * along * P[l][m];
    }
  }

  // Geocentric north to geodetic north
  const tilt = Math.atan2(sin, cos) - φ;
  const x = north * Math.cos(tilt) - down * Math.sin(tilt);
  return (Math.atan2(east, x) * 180) / Math.PI;
}
