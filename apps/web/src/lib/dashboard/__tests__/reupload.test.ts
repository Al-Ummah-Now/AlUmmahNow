import { AR_TRANSLATIONS, EN_TRANSLATIONS, UPLOAD_ISSUE_CODES } from '@al-ummah/shared-types';
import { canReupload, needsReupload, reuploadHref, uploadIssueText } from '../reupload';
import type { VideoObject } from '@/interfaces';
import { studioReuploadHref } from '@/lib/studio/links';

const video = (v: Partial<VideoObject>) => ({ id: 'v1', title: 'Talk', ...v }) as VideoObject;

describe('studio re-upload action', () => {
  it('shows for an upload flagged needs_reupload and for an older failed upload, not otherwise', () => {
    expect(needsReupload(video({ uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', reason: 'gone' } }))).toBe(true);
    expect(needsReupload(video({ uploadStatus: 'failed' }))).toBe(true);
    expect(needsReupload(video({ uploadStatus: 'uploading' }))).toBe(false);
    expect(needsReupload(video({ uploadStatus: 'ready' }))).toBe(false);
    expect(needsReupload(video({ uploadStatus: 'processing', processingIssue: { kind: 'stalled' } }))).toBe(false);
  });

  it('links to the upload page in re-upload mode for the same video', () => {
    expect(reuploadHref('ar', video({ id: 'a b', title: 'محاضرة & Q' }))).toBe(
      `/ar/upload?resume=a+b&title=${encodeURIComponent('محاضرة').replace(/%20/g, '+')}+%26+Q`,
    );
    expect(reuploadHref('en', video({ title: '' }))).toBe('/en/upload?resume=v1');
  });

  it('carries the original file name and size, so the upload page can say which file to look for', () => {
    expect(reuploadHref('en', video({ originalFilename: 'C:\\clips\\seerah ep11.mp4', fileSize: 5000 }))).toBe(
      '/en/upload?resume=v1&title=Talk&file=seerah+ep11.mp4&size=5000',
    );
    // A size that is not a whole positive number of bytes is left out
    expect(reuploadHref('en', video({ fileSize: -1 }))).toBe('/en/upload?resume=v1&title=Talk');
    expect(studioReuploadHref('en', 'c1', { id: 'v1', originalFilename: 'a.mov', fileSize: 7 })).toBe('/en/upload?resume=v1&file=a.mov&size=7&channel=c1');
  });

  it('carries each language\'s title, so the form fills each tab with its own', () => {
    const href = reuploadHref('ar', video({ titleLocalized: { en: 'The Makkan years, episode 11', ar: 'السيرة المكية، الحلقة ١١' } }));
    const params = new URL(href, 'https://x.test').searchParams;
    expect(params.get('titleEn')).toBe('The Makkan years, episode 11');
    expect(params.get('titleAr')).toBe('السيرة المكية، الحلقة ١١');
    // An empty language is left out
    expect(reuploadHref('en', video({ titleLocalized: { en: 'Talk', ar: '  ' } }))).toBe('/en/upload?resume=v1&title=Talk&titleEn=Talk');
    expect(studioReuploadHref('en', 'c1', { id: 'v1', title: 'Talk', titleLocalized: { ar: 'درس' } })).toBe(
      '/en/upload?resume=v1&title=Talk&titleAr=%D8%AF%D8%B1%D8%B3&channel=c1',
    );
  });

  it('says why in the page language, by code, else by kind; the stored English reason is never shown', () => {
    for (const { issue } of [EN_TRANSLATIONS.upload, AR_TRANSLATIONS.upload]) {
      for (const code of UPLOAD_ISSUE_CODES) {
        expect(uploadIssueText(video({ processingIssue: { kind: 'encode_failed', reason: 'raw', code } }), issue)).toBe(issue[code]);
      }
      expect(uploadIssueText(video({ processingIssue: { kind: 'needs_reupload', reason: 'raw' } }), issue)).toBe(issue.needs_reupload);
      // Part of the file is here: the same file goes on, nothing is sent again
      expect(uploadIssueText(video({ processingIssue: { kind: 'needs_reupload', reason: 'raw', canContinue: true } }), issue)).toBe(issue.upload_stopped);
      expect(uploadIssueText(video({ processingIssue: { kind: 'encode_failed', code: 'new' as never } }), issue)).toBe(issue.encode_failed);
      expect(uploadIssueText(video({ processingIssue: { kind: 'needs_reupload', code: 'stalled' as never } }), issue)).toBe(issue.needs_reupload);
      expect(uploadIssueText(video({ processingIssue: { kind: 'new' as never } }), issue)).toBeNull();
      expect(uploadIssueText(video({ processingIssue: { kind: 'stalled' } }), issue)).toBeNull();
      expect(uploadIssueText(video({}), issue)).toBeNull();
    }
    expect(EN_TRANSLATIONS.upload.issue.upload_stopped).toBe('The file did not arrive complete. Choose the same video file to continue.');
    expect(AR_TRANSLATIONS.upload.issue.upload_stopped).toBe('لم يصل الملف كاملًا. اختر ملف المرئي نفسه للمتابعة.');
    expect(Object.values(AR_TRANSLATIONS.upload.issue).join(' ')).not.toMatch(/[a-z]|فيديو/i);
  });

  it('a file that arrived changed is sent again by the team', () => {
    expect(canReupload(video({ processingIssue: { kind: 'needs_reupload', code: 'source_changed' } }))).toBe(false);
    expect(canReupload(video({ processingIssue: { kind: 'encode_failed', code: 'audio_only' } }))).toBe(true);
    expect(canReupload(video({}))).toBe(true);
  });
});
