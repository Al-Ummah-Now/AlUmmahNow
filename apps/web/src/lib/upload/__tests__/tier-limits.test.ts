/**
 * The tier's upload limits on the upload page (#1429): files over the size or length limit are
 * refused before anything uploads, lengths are read only when the tier limits them, and an account
 * without limits behaves as before.
 */
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { channelUploadLimitsOf, checkFilesAgainstLimits, formatLengthLimit, formatSizeLimit, measuredSeconds, NO_UPLOAD_LIMITS, uploadLimitsOf } from '../tier-limits';

const MB = 1024 * 1024;
const file = (name: string, size: number) => {
  const f = new File(['x'], name, { type: 'video/mp4' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

describe('uploadLimitsOf', () => {
  it('no answer or an older server: no limits, a full batch', () => {
    expect(uploadLimitsOf(null)).toEqual(NO_UPLOAD_LIMITS);
    expect(uploadLimitsOf({})).toEqual({ maxFileBytes: null, maxDurationSeconds: null, maxBatchFiles: 15 });
  });
  it('keeps the tier limits and never goes past the batch ceiling', () => {
    expect(uploadLimitsOf({ uploadLimits: { maxFileBytes: 500 * MB, maxDurationSeconds: 3600, maxBatchFiles: 99 } })).toEqual({
      maxFileBytes: 500 * MB,
      maxDurationSeconds: 3600,
      maxBatchFiles: 15,
    });
  });
});

describe('channelUploadLimitsOf', () => {
  const access = {
    channelUploadLimits: {
      ch_small: { maxFileBytes: 200 * MB, maxDurationSeconds: 1800, maxBatchFiles: 3 },
      ch_odd: { maxFileBytes: -1, maxDurationSeconds: 0, maxBatchFiles: 40 },
    },
  };
  it("a channel the user helps run takes its owner's tier limits", () => {
    expect(channelUploadLimitsOf(access, 'ch_small')).toEqual({ maxFileBytes: 200 * MB, maxDurationSeconds: 1800, maxBatchFiles: 3 });
  });
  it('bad values fall back to no limit and the batch ceiling', () => {
    expect(channelUploadLimitsOf(access, 'ch_odd')).toEqual({ maxFileBytes: null, maxDurationSeconds: null, maxBatchFiles: 15 });
  });
  it('a channel not listed, no answer or an older server: no limits (the server decides)', () => {
    expect(channelUploadLimitsOf(access, 'ch_other')).toEqual(NO_UPLOAD_LIMITS);
    expect(channelUploadLimitsOf(null, 'ch_small')).toEqual(NO_UPLOAD_LIMITS);
    expect(channelUploadLimitsOf({}, 'ch_small')).toEqual(NO_UPLOAD_LIMITS);
  });
});

describe('formatting', () => {
  it('sizes and lengths in the page language', () => {
    expect(formatSizeLimit(EN_TRANSLATIONS, 500 * MB)).toBe('500 MB');
    expect(formatSizeLimit(EN_TRANSLATIONS, 1536 * MB)).toBe('1.5 GB');
    expect(formatLengthLimit(EN_TRANSLATIONS, 120 * 60)).toBe('2 hours');
    expect(formatLengthLimit(EN_TRANSLATIONS, 45 * 60)).toBe('45 minutes');
  });
});

describe('checkFilesAgainstLimits', () => {
  it('names the first file over the size limit', async () => {
    const result = await checkFilesAgainstLimits([file('a.mp4', MB), file('big.mp4', 600 * MB)], { ...NO_UPLOAD_LIMITS, maxFileBytes: 500 * MB }, EN_TRANSLATIONS, 'en');
    expect(result.message).toContain('big.mp4');
    expect(result.message).toContain('500 MB');
  });

  it('reads lengths only when the tier limits them, and keeps them for the initiate', async () => {
    const probe = jest.fn(async (f: File) => (f.name === 'long.mp4' ? 7200 : 60));
    const none = await checkFilesAgainstLimits([file('long.mp4', MB)], NO_UPLOAD_LIMITS, EN_TRANSLATIONS, 'en', undefined, probe);
    expect(none.message).toBeNull();
    expect(probe).not.toHaveBeenCalled();

    const short = file('short.mp4', MB);
    const limited = { ...NO_UPLOAD_LIMITS, maxDurationSeconds: 3600 };
    const ok = await checkFilesAgainstLimits([short], limited, EN_TRANSLATIONS, 'en', undefined, probe);
    expect(ok.message).toBeNull();
    expect(measuredSeconds(short)).toBe(60);
    const long = await checkFilesAgainstLimits([short, file('long.mp4', MB)], limited, EN_TRANSLATIONS, 'en', undefined, probe);
    expect(long.message).toContain('long.mp4');
    expect(long.message).toContain('60 minutes');
  });

  it('a length the browser cannot read is left to the server', async () => {
    const result = await checkFilesAgainstLimits([file('x.mkv', MB)], { ...NO_UPLOAD_LIMITS, maxDurationSeconds: 60 }, EN_TRANSLATIONS, 'en', undefined, async () => null);
    expect(result.message).toBeNull();
  });
});
