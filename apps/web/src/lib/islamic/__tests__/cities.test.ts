import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CityCatalogue, cityPlace, cityName } from '../cities';
import { qiblaBearing } from '../qibla';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));

const ROWS = [
  '360630\t30.0626\t31.2497\tEG\tAfrica/Cairo\tCairo\tالقاهرة',
  '361058\t31.2018\t29.9158\tEG\tAfrica/Cairo\tAlexandria\tالإسكندرية',
  '104515\t21.4266\t39.8256\tSA\tAsia/Riyadh\tMakkah\tمكة المكرمة',
  '4744091\t38.8048\t-77.0469\tUS\tAmerica/New_York\tAlexandria\t\tVirginia\tفرجينيا',
  '3448439\t-23.5475\t-46.6361\tBR\tAmerica/Sao_Paulo\tSao Paulo\tساو باولو',
  '2198148\t-18.1416\t178.4415\tFJ\tPacific/Fiji\tSuva\tسوفا',
].join('\n') + '\n';
const catalogue = CityCatalogue.parse(ROWS);
const names = (q: string) => catalogue.search(q).map((c) => c.id);

describe('city catalogue', () => {
  it('finds a city in either language, however its letters are typed, larger cities first', () => {
    expect(catalogue.size).toBe(6);
    expect(names('alex')).toEqual(['361058', '4744091']);
    expect(names('قاهره')).toEqual(['360630']);
    expect(names('الاسكندرية')).toEqual(['361058']);
    expect(names('São p')).toEqual(['3448439']);
    expect(names('paulo')).toEqual(['3448439']);
    expect(names('مكرمة')).toEqual(['104515']);
    expect(names('  ')).toEqual([]);
    expect(names('zzz')).toEqual([]);
  });

  it('names a city in the reader’s language, else its usual name, with its country', () => {
    const [egypt, us] = catalogue.search('alexandria');
    expect(cityName(egypt, 'ar')).toBe('الإسكندرية');
    expect(cityName(us, 'ar')).toBe('Alexandria');
    expect(cityPlace(egypt, 'ar')).toBe('مصر');
    expect(cityPlace(us, 'en')).toBe('Virginia, United States');
    expect(cityPlace(us, 'ar')).toBe('فرجينيا، الولايات المتحدة');
  });

  it('finds the nearest city, also across the date line', () => {
    expect(catalogue.nearest(29.9, 31.2)?.id).toBe('360630');
    expect(catalogue.nearest(-17, -179.5)?.id).toBe('2198148');
  });
});

describe('Qibla', () => {
  const { qibla } = JSON.parse(readFileSync(join(__dirname, '../../../../../../docs/islamic-features/test-vectors.json'), 'utf8')) as {
    qibla: { toleranceDegrees: number; bearings: Array<{ city: string; latitude: number; longitude: number; bearing: number }> };
  };
  it.each(qibla.bearings)('from $city', ({ latitude, longitude, bearing }) => {
    expect(Math.abs(qiblaBearing(latitude, longitude) - bearing)).toBeLessThan(qibla.toleranceDegrees);
  });
});
