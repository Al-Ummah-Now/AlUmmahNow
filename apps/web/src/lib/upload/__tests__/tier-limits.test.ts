/**
 * The tier's upload limits on the upload page (#1429): files over the size or length limit are
 * refused before anything uploads, lengths are read only when the tier limits them, and an account
 * without limits behaves as before.
 */
import { channelUploadLimitsOf, filesOverLimits, measuredSeconds, NO_UPLOAD_LIMITS, uploadLimitsOf } from '../tier-limits';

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

describe('filesOverLimits', () => {
  it('finds the files over the size limit and leaves the others', async () => {
    const big = file('big.mp4', 600 * MB);
    await expect(filesOverLimits([file('a.mp4', MB), big], { ...NO_UPLOAD_LIMITS, maxFileBytes: 500 * MB })).resolves.toEqual([{ file: big, reason: 'large' }]);
  });

  it('reads lengths only when the tier limits them, and keeps them for the initiate', async () => {
    const probe = jest.fn(async (f: File) => (f.name === 'long.mp4' ? 7200 : 60));
    await expect(filesOverLimits([file('long.mp4', MB)], NO_UPLOAD_LIMITS, probe)).resolves.toEqual([]);
    expect(probe).not.toHaveBeenCalled();

    const short = file('short.mp4', MB);
    const long = file('long.mp4', MB);
    await expect(filesOverLimits([short, long], { ...NO_UPLOAD_LIMITS, maxDurationSeconds: 3600 }, probe)).resolves.toEqual([{ file: long, reason: 'long' }]);
    expect(measuredSeconds(short)).toBe(60);
  });

  it('a length the browser cannot read is left to the server', async () => {
    await expect(filesOverLimits([file('x.mkv', MB)], { ...NO_UPLOAD_LIMITS, maxDurationSeconds: 60 }, async () => null)).resolves.toEqual([]);
  });
});
