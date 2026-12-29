/** Every state's words, icon, bar and buttons, against the approved design (AUN-959). */
import { AR_TRANSLATIONS as ar, EN_TRANSLATIONS as en } from '@al-ummah/shared-types';
import { finishByText } from '../finish-by';
import { rowView, type RowInput } from '../row-view';

const now = new Date(2027, 0, 10, 12);
const view = (row: Partial<RowInput>, lang: 'en' | 'ar' = 'en') => rowView(lang === 'ar' ? ar : en, lang, { status: 'uploading', progress: 42.9, ...row }, now);
const up = en.uploadStatus.line;

describe('rowView', () => {
  it('uploading: the share and the time left, never rounded up', () => {
    expect(view({ timeLeft: { unit: 'minutes', count: 4 } })).toMatchObject({ state: 'uploading', text: '42% uploaded, about 4 minutes left', bar: 'moving', percent: 42, actions: ['pause', 'cancel'] });
    expect(view({ progress: 99.99 }).percent).toBe(99);
    expect(view({ timeLeft: { unit: 'minutes', count: 4 } }, 'ar').text).toMatch(/٤٢/);
  });
  it.each<[string, Partial<RowInput>, string, string[]]>([
    ['slow', { slow: true }, '42% uploaded', ['pause', 'cancel']],
    ['offline', { phase: 'waiting' }, up.offline, ['pause', 'cancel']],
    ['turn', { phase: 'turn' }, up.turn, ['pause', 'cancel']],
    ['signIn', { phase: 'signin' }, up.signIn, ['signIn', 'remove']],
    ['done', { status: 'completed', progress: 100 }, up.done, ['remove']],
    ['deleted', { status: 'failed', stop: { reason: 'deleted' } }, up.deleted, ['remove']],
    ['account', { status: 'failed', stop: { reason: 'account' } }, up.account, ['remove']],
    ['terms', { status: 'failed', stop: { reason: 'terms' } }, up.termsNeed, ['terms', 'remove']],
    ['large', { status: 'failed', stop: { reason: 'large' } }, up.large, ['choose', 'remove']],
    ['long', { status: 'failed', stop: { reason: 'long' } }, up.long, ['choose', 'remove']],
    ['gone', { status: 'failed', stop: { reason: 'gone' } }, up.gone, ['choose', 'remove']],
    ['plan', { status: 'failed', stop: { reason: 'plan' } }, up.plan, ['again', 'remove']],
    ['pageClosed', { status: 'paused', pageClosed: true }, up.pageClosed.replace('{percent}', '42%'), ['choose', 'remove']],
  ])('%s', (state, row, text, actions) => {
    expect(view(row)).toMatchObject({ state, text, actions });
  });
  it('going on says from where, until the share moves', () => {
    expect(view({ goingOnFrom: 42 }).text).toBe(up.goingOn.replace('{percent}', '42%'));
  });
  it('another file for an unfinished upload is refused in a sentence', () => {
    expect(view({ status: 'paused', pageClosed: true, otherFile: true }).more).toBe(up.otherFile);
  });
  it('says the last day only when it is near, and nothing when nothing is removed', () => {
    expect(view({ status: 'paused', finishBy: '2027-01-11' })).toMatchObject({ state: 'finishBy' });
    expect(view({ status: 'paused', finishBy: '2027-01-11' }).text).toContain('January 11');
    expect(view({ status: 'paused', finishBy: '2027-01-11' }, 'ar').text).toContain('١١');
    for (const finishBy of [undefined, '2027-01-24', 'nonsense']) expect(view({ status: 'paused', finishBy }).state).toBe('paused');
  });
  it('no row names one of our limits', () => {
    for (const reason of ['large', 'long', 'plan', 'account'] as const) {
      const { text, more } = view({ status: 'failed', stop: { reason, retryAt: now.getTime() + 3 * 3600_000 } });
      expect(`${text} ${more ?? ''}`).not.toMatch(/limit|GB|MB|maximum|quota/i);
    }
  });
});

describe('finishByText', () => {
  it('is the same calendar day wherever the browser is', () => {
    // The formatter is told UTC, so a zone west of it can not turn the 11th into the 10th
    const spy = jest.spyOn(Date.prototype, 'getTimezoneOffset');
    for (const offset of [720, 300, 0, -180, -840]) {
      spy.mockReturnValue(offset);
      expect(finishByText('en', '2027-01-11', new Date(2027, 0, 11, 23, 59))).toBe('January 11');
      expect(finishByText('en', '2027-01-11', new Date(2027, 0, 9, 0, 1))).toBe('January 11');
    }
    spy.mockRestore();
    expect(finishByText('en', '2027-01-11', new Date(2027, 0, 8, 23, 59))).toBeNull();
  });
});
