import { MAX_BULK_SELECTION, parseVideosQuery, rowActions, studioVideoTitle, videosQueryString } from '../videos';

describe('parseVideosQuery', () => {
  it('defaults to All (every video, owner 2026-12-15), newest', () => {
    expect(parseVideosQuery(new URLSearchParams())).toMatchObject({ status: 'all', sort: 'newest', visibility: 'all', type: 'all', duration: 'all', q: '' });
  });

  it('reads valid values', () => {
    expect(parseVideosQuery(new URLSearchParams('status=drafts&sort=views&visibility=private&type=shorts&duration=long&q=hi&category=tafsir&language=ar')))
      .toEqual({ status: 'drafts', sort: 'views', visibility: 'private', type: 'shorts', duration: 'long', q: 'hi', category: 'tafsir', language: 'ar', uploaded: 'all', view: 'list', calendarView: 'month' });
  });

  it('ignores values it does not know', () => {
    expect(parseVideosQuery(new URLSearchParams('status=nope&sort=x&type=live'))).toMatchObject({ status: 'all', sort: 'newest', type: 'all' });
  });

  it('keeps the calendar settings', () => {
    expect(parseVideosQuery(new URLSearchParams('status=scheduled&view=calendar&calendarView=week'))).toMatchObject({ view: 'calendar', calendarView: 'week' });
  });
});

describe('videosQueryString', () => {
  it('leaves out defaults, so links stay short', () => {
    expect(videosQueryString(parseVideosQuery(new URLSearchParams()))).toBe('');
  });

  it('writes what differs', () => {
    expect(videosQueryString({ ...parseVideosQuery(new URLSearchParams()), status: 'failed', q: 'a b' })).toBe('status=failed&q=a+b');
  });

  it('round trips', () => {
    const q = parseVideosQuery(new URLSearchParams('status=scheduled&view=calendar&calendarView=day&sort=title'));
    expect(parseVideosQuery(new URLSearchParams(videosQueryString(q)))).toEqual(q);
  });
});

describe('rowActions', () => {
  it('leaves a video waiting for its premiere to the premiere (wiki E17)', () => {
    expect(rowActions('scheduled', 'owner')).toContain('publishNow');
    expect(rowActions('scheduled', 'owner', false, null, false, true, true)).toEqual(['edit', 'delete']);
  });

  it('offers a published video everything for the owner', () => {
    expect(rowActions('published', 'owner')).toEqual(['edit', 'view', 'analytics', 'copyLink', 'schedule', 'delete']);
  });

  it('does not offer to schedule a public video, which the API refuses', () => {
    expect(rowActions('published', 'owner', true)).toEqual(['edit', 'view', 'analytics', 'copyLink', 'delete']);
  });

  it('gives an editor no analytics', () => {
    expect(rowActions('published', 'editor')).toEqual(['edit', 'view', 'copyLink', 'schedule', 'delete']);
  });

  it('offers schedule actions on a scheduled video', () => {
    expect(rowActions('scheduled', 'owner')).toEqual(['edit', 'reschedule', 'publishNow', 'cancelSchedule', 'delete']);
  });

  it('offers only delete while processing', () => {
    expect(rowActions('processing', 'owner')).toEqual(['delete']);
  });

  it('offers a new upload for a failed upload', () => {
    expect(rowActions('failed', 'owner', false, 'upload', false, true, false, 'upload_again')).toEqual(['retryUpload', 'edit', 'delete']);
    expect(rowActions('failed', 'owner', false, 'upload', false, false, false, 'upload_again')).toEqual(['edit', 'delete']);
  });

  it('offers reprocessing from a stored original while new uploads are switched off', () => {
    expect(rowActions('failed', 'editor', false, 'upload', false, false, false, 'process_again')).toEqual(['processAgain', 'edit', 'delete']);
    expect(rowActions('failed', 'owner', false, 'upload', false, true, false, 'contact_team')).toEqual(['edit', 'delete']);
    expect(rowActions('failed', 'moderator', false, 'upload', false, true, false, 'process_again')).toEqual([]);
  });

  it('offers to publish again for a failed scheduled publish', () => {
    expect(rowActions('failed', 'owner', false, 'publish')).toEqual(['retryPublish', 'edit', 'delete']);
  });

  it('offers no retry a role can\'t do', () => {
    expect(rowActions('failed', 'moderator', false, 'publish')).toEqual([]);
    expect(rowActions('failed', 'moderator', false, 'upload')).toEqual([]);
  });

  it('offers publish on a draft', () => {
    expect(rowActions('drafts', 'owner')).toEqual(['edit', 'publishNow', 'schedule', 'delete']);
  });

  it('caps the selection at the API limit', () => {
    expect(MAX_BULK_SELECTION).toBe(50);
  });
});

describe('studioVideoTitle', () => {
  const video = { title: 'Tafsir of Surat Al-Kahf, part 3', titleLocalized: { en: 'Tafsir of Surat Al-Kahf, part 3', ar: 'تفسير سورة الكهف، الجزء الثالث' } };
  it('uses the page language\'s version when there is one', () => {
    expect(studioVideoTitle(video, 'ar')).toBe('تفسير سورة الكهف، الجزء الثالث');
    expect(studioVideoTitle(video, 'en')).toBe('Tafsir of Surat Al-Kahf, part 3');
  });
  it('falls back to the title as entered', () => {
    expect(studioVideoTitle({ title: 'درس', titleLocalized: { ar: '  ' } }, 'ar')).toBe('درس');
    expect(studioVideoTitle({ title: 'Lesson' }, 'ar')).toBe('Lesson');
  });
});
