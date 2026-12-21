import { File as NodeFile } from 'node:buffer';
import { validateSubtitleFile } from '../subtitle-validation';
import { MAX_SUBTITLE_FILE_SIZE } from '@al-ummah/shared-types';

const validate = (contents: string | Uint8Array, name = 'lecture.vtt') =>
  validateSubtitleFile(new NodeFile([contents], name) as unknown as File);

describe('subtitle upload preview', () => {
  it.each([
    ['lecture.vtt', 'WEBVTT\n\n00:00.000 --> 00:01.000 align:start\nالسلام عليكم'],
    ['lecture.srt', '\r1\r00:00:00.0 --> 00:00:01,00\rالسلام عليكم'],
    ['lecture.sbv', '0:00:00.000, 0:00:01.000\nالسلام عليكم'],
  ])('previews the server-supported cues in %s', async (name, contents) => {
    expect(await validate(contents, name)).toMatchObject({
      valid: true, preview: [{ startTime: '00:00:00.000', endTime: '00:00:01.000', text: 'السلام عليكم' }],
    });
  });

  it('counts decoded UTF-8 bytes, including Arabic and excluding the BOM', async () => {
    const prefix = 'WEBVTT\n\nNOTE ';
    const suffix = '\n\n00:00 --> 00:01\nمرحبا';
    const remaining = MAX_SUBTITLE_FILE_SIZE - Buffer.byteLength(prefix + suffix);
    const track = prefix + 'ب'.repeat(Math.floor(remaining / 2)) + ' '.repeat(remaining % 2) + suffix;
    expect((await validate('\uFEFF' + track)).valid).toBe(true);
    expect((await validate(track + 'ب')).valid).toBe(false);
  });

  it('keeps malformed timings out of the upload', async () => {
    expect((await validate('WEBVTT\n\n00:05 --> 00:02\nمرحبا')).valid).toBe(false);
  });
});
