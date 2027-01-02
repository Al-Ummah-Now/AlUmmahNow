/**
 * Story 1.2 AC 1, 2: only allowlisted global listeners are registered;
 * suspicious listeners are blocked and logged.
 */
import { EventListenerValidator, createOriginCheckedHandler } from '../EventListenerValidator';
import { BEFORE_UNLOAD } from '../allowlist';
import { SecurityEventLogger, type SecurityEvent } from '../SecurityEventLogger';

function makeLogger() {
  const shipped: SecurityEvent[][] = [];
  const logger = new SecurityEventLogger({ batchSize: 1000, transport: async (_e, events) => void shipped.push(events) });
  return { logger, shipped };
}

describe('EventListenerValidator', () => {
  let validator: EventListenerValidator;
  let logger: SecurityEventLogger;

  beforeEach(() => {
    ({ logger } = makeLogger());
    validator = new EventListenerValidator({ logger });
  });

  afterEach(() => validator.uninstall());

  describe('validate()', () => {
    it('allows allowlisted event types with plain handlers', () => {
      expect(validator.validate('keydown', () => undefined)).toEqual({ allowed: true, suspicious: [] });
      expect(validator.validate('resize', { handleEvent: () => undefined }).allowed).toBe(true);
    });

    it('allows event types that are not allowlisted but flags them once per type', () => {
      expect(validator.validate('keypress-logger', () => undefined)).toEqual({
        allowed: true,
        suspicious: ['event-type-not-allowlisted'],
      });
      // Reported only once per type
      expect(validator.validate('keypress-logger', () => undefined)).toEqual({ allowed: true, suspicious: [] });
    });

    it('allows every event React delegates to the document root (controlled inputs need input/beforeinput)', () => {
      for (const type of ['input', 'beforeinput', 'compositionend', 'submit', 'select', 'dblclick', 'mouseover', 'timeupdate', 'toggle']) {
        expect(validator.validate(type, () => undefined).allowed).toBe(true);
      }
    });

    it('allows the Radix layer update event (dialogs stay clickable)', () => {
      expect(validator.validate('dismissableLayer.update', () => undefined).allowed).toBe(true);
    });

    it('rejects invalid listeners and event types', () => {
      expect(validator.validate('', () => undefined).reason).toBe('invalid-event-type');
      expect(validator.validate('x'.repeat(65), () => undefined).reason).toBe('invalid-event-type');
      expect(validator.validate('keydown', 'alert(1)' as unknown as EventListener).reason).toBe('invalid-listener');
    });

    it.each([
      ['eval', function handler() { return eval('1'); }],
      ['function-constructor', function handler() { return new Function('return 1')(); }],
      ['document-write', function handler() { document.write('<p>x</p>'); }],
      ['javascript-url', function handler() { location.href = 'javascript:alert(1)'; }],
      ['string-timer', function handler() { setTimeout('alert(1)' as unknown as () => void, 0); }],
    ])('blocks handlers using %s', (id, handler) => {
      expect(validator.validate('keydown', handler as EventListener)).toEqual({ allowed: false, reason: `blocked-pattern:${id}` });
    });

    it('flags but allows suspicious handlers', () => {
      const handler = () => document.cookie;
      expect(validator.validate('keydown', handler)).toEqual({ allowed: true, suspicious: ['cookie-access'] });
    });

    it('supports explicit block/allow overrides', () => {
      validator.block('resize');
      expect(validator.validate('resize', () => undefined).allowed).toBe(false);
      validator.allow('resize');
      validator.allow('my-custom-event');
      expect(validator.validate('resize', () => undefined).allowed).toBe(true);
      expect(validator.validate('my-custom-event', () => undefined).allowed).toBe(true);
    });

    describe('listeners we register on purpose', () => {
      // As the production build writes them
      const written = (source: string) => new Function(`return (${source})`)() as EventListener;
      const LEAVE = '()=>d.abort()';
      const START_LEAVING = 'function(){B=performance.now(),setTimeout(()=>{null!==B&&(B=performance.now())})}';
      const reported = { allowed: true, suspicious: ['event-type-not-allowlisted'] };

      it.each([LEAVE, START_LEAVING])("does not report Next.js's own 'beforeunload' listener %s", source => {
        expect(validator.validate(BEFORE_UNLOAD, written(source))).toEqual({ allowed: true, suspicious: [] });
      });

      it.each([
        ['another listener', '()=>{}'],
        ['one that does more', '()=>{d.abort();send(location.href)}'],
        ['one that does more after it', '()=>d.abort()||send(1)'],
        ['one that passes something on', '()=>d.abort(document.title)'],
        ['a longer path', '()=>a.b.abort()'],
        ['a changed clock', 'function(){B=performance.now(),setTimeout(()=>{null!==B&&(C=performance.now())})}'],
        ['a longer clock', 'function(){B=performance.now(),setTimeout(()=>{null!==B&&(B=performance.now())}),send(1)}'],
      ])("reports %s on 'beforeunload', also after the known ones", (_name, source) => {
        validator.validate(BEFORE_UNLOAD, written(LEAVE));
        validator.validate(BEFORE_UNLOAD, written(START_LEAVING));
        expect(validator.validate(BEFORE_UNLOAD, written(source))).toEqual(reported);
      });

      it('reports a known source on any other unlisted type, and as an object listener', () => {
        expect(validator.validate('totally-unknown', written(LEAVE))).toEqual(reported);
        expect(validator.validate(BEFORE_UNLOAD, { handleEvent: written(LEAVE) })).toEqual(reported);
      });

      it('still blocks a blocked pattern on beforeunload', () => {
        expect(validator.validate(BEFORE_UNLOAD, written('()=>eval("1")'))).toEqual({ allowed: false, reason: 'blocked-pattern:eval' });
      });

      it('does not report a vouched function for that pattern on that type, and nothing else', () => {
        const make = () => () => void navigator.sendBeacon('/api/rum', '{}');
        const ours = make();
        validator.vouch(ours, 'pagehide', 'beacon-exfiltration');
        const beacon = { allowed: true, suspicious: ['beacon-exfiltration'] };
        expect(validator.validate('pagehide', ours)).toEqual({ allowed: true, suspicious: [] });
        expect(validator.validate('pagehide', ours)).toEqual({ allowed: true, suspicious: [] });
        expect(validator.validate('keydown', ours)).toEqual(beacon);
        // The same source, another function
        expect(validator.validate('pagehide', make())).toEqual(beacon);
      });

      it('reports what else a vouched function does, and blocks it all the same', () => {
        const reads = () => navigator.sendBeacon('/api/rum', document.cookie);
        validator.vouch(reads, 'pagehide', 'beacon-exfiltration');
        expect(validator.validate('pagehide', reads)).toEqual({ allowed: true, suspicious: ['cookie-access'] });
        const evaluates = written('()=>{navigator.sendBeacon("/api/rum",eval("1"))}');
        validator.vouch(evaluates, 'pagehide', 'beacon-exfiltration');
        expect(validator.validate('pagehide', evaluates).allowed).toBe(false);
      });
    });

    it('validates within the 10ms performance budget', () => {
      const handlers = Array.from({ length: 200 }, (_, i) => () => i);
      const start = performance.now();
      handlers.forEach(h => validator.validate('keydown', h));
      expect((performance.now() - start) / handlers.length).toBeLessThan(10);
    });
  });

  describe('install()', () => {
    it('registers allowlisted global listeners normally', () => {
      validator.install();
      const handler = jest.fn();
      window.addEventListener('resize', handler);
      window.dispatchEvent(new Event('resize'));
      expect(handler).toHaveBeenCalledTimes(1);
      window.removeEventListener('resize', handler);
    });

    it('allows animationcancel on document without logging a suspicious listener', () => {
      validator.install();
      const handler = jest.fn();
      document.addEventListener('animationcancel', handler);
      document.dispatchEvent(new Event('animationcancel'));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(logger.getBufferedEvents()).toEqual([]);
      document.removeEventListener('animationcancel', handler);
    });

    it('registers non-allowlisted global listeners (e.g. media events) and reports them', () => {
      validator.install();
      const handler = jest.fn();
      document.addEventListener('totally-unknown', handler);
      document.dispatchEvent(new Event('totally-unknown'));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(logger.getBufferedEvents()).toEqual([
        expect.objectContaining({
          type: 'listener_suspicious',
          reason: 'event-type-not-allowlisted',
          context: expect.objectContaining({ target: 'document', eventType: 'totally-unknown' }),
        }),
      ]);
    });

    it('blocks injected handlers on allowlisted types with high severity', () => {
      validator.install();
      // Typical injected keylogger: exfiltrates keys through a constructed function.
      const injected = function (e: KeyboardEvent) { new Function('k', 'return k')(e.key); };
      window.addEventListener('keydown', injected as EventListener);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      const [event] = logger.getBufferedEvents();
      expect(event).toMatchObject({ type: 'listener_blocked', severity: 'high', reason: 'blocked-pattern:function-constructor' });
    });

    it('passes null-listener feature probes through without logging', () => {
      validator.install();
      let passiveRead = false;
      const options = Object.defineProperty({}, 'passive', { get: () => (passiveRead = true) });
      window.addEventListener('test', null as unknown as EventListener, options as AddEventListenerOptions);
      expect(passiveRead).toBe(true);
      expect(logger.getBufferedEvents()).toHaveLength(0);
    });

    it('does not intercept element-scoped listeners', () => {
      validator.install();
      const el = document.createElement('div');
      const handler = jest.fn();
      el.addEventListener('totally-unknown', handler);
      el.dispatchEvent(new Event('totally-unknown'));
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('report mode logs but still registers', () => {
      const reportOnly = new EventListenerValidator({ logger, mode: 'report' });
      reportOnly.install();
      const handler = jest.fn();
      document.addEventListener('totally-unknown', handler);
      document.dispatchEvent(new Event('totally-unknown'));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(logger.getBufferedEvents()).toHaveLength(1);
      reportOnly.uninstall();
    });

    it('uninstall restores the native addEventListener', () => {
      const original = document.addEventListener;
      validator.install();
      expect(document.addEventListener).not.toBe(original);
      validator.uninstall();
      expect(document.addEventListener).toBe(original);
      expect(Object.prototype.hasOwnProperty.call(document, 'addEventListener')).toBe(false);
    });

    it('is idempotent', () => {
      validator.install();
      const guarded = window.addEventListener;
      validator.install();
      expect(window.addEventListener).toBe(guarded);
    });
  });
});

describe('createOriginCheckedHandler', () => {
  it('only forwards messages from trusted origins with plain payloads', () => {
    const { logger } = makeLogger();
    const handler = jest.fn();
    const checked = createOriginCheckedHandler(['https://iframe.mediadelivery.net'], handler, logger);

    checked(new MessageEvent('message', { origin: 'https://evil.example', data: { type: 'x' } }));
    checked(new MessageEvent('message', { origin: 'https://iframe.mediadelivery.net', data: new Date() }));
    checked(new MessageEvent('message', { origin: 'https://iframe.mediadelivery.net', data: { type: 'ready' } }));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(logger.getBufferedEvents().map(e => e.reason)).toEqual(['untrusted-origin', 'non-plain-payload']);
  });
});
