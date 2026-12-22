import { normalizeClientEvents } from '../client-events';

describe('normalizeClientEvents', () => {
  it('passes A/B test batches through', () => {
    const result = normalizeClientEvents({ events: [{ eventType: 'exposure' }, 'junk'], userAgent: 'UA', referrer: 'r' });
    expect(result).toEqual({ events: [{ eventType: 'exposure' }], userAgent: 'UA', referrer: 'r' });
  });

  it('flattens single and batched web vitals', () => {
    expect(normalizeClientEvents({ type: 'web-vitals', data: { name: 'LCP', value: 1 } }).events)
      .toEqual([{ metricType: 'web-vitals', name: 'LCP', value: 1 }]);
    expect(normalizeClientEvents({ type: 'web-vitals-batch', data: [{ name: 'CLS' }, { name: 'FID' }] }).events).toHaveLength(2);
  });

  it('wraps player performance objects and rejects non-objects', () => {
    expect(normalizeClientEvents({ fps: 30 }).events).toEqual([{ metricType: 'video-performance', fps: 30 }]);
    expect(normalizeClientEvents('nope').events).toEqual([]);
  });

  it('caps batches at 100 events', () => {
    const events = Array.from({ length: 150 }, (_, i) => ({ i }));
    expect(normalizeClientEvents({ events }).events).toHaveLength(100);
  });
});
