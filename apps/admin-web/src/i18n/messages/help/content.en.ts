/** Card and sign help shared by the video, channel and user pages, English (`content.*` in lib/help/ids.ts); content.ar.ts has the same keys. */
const content = {
  area: {
    title: 'Videos and channels: shared cards',
    intro: 'Cards and signs that appear on several content pages: reports, background jobs, admin history, deleted items and the processing of a video.',
  },
  items: {
    reports: {
      label: 'Reports',
      tip: 'Reports people filed about this item, with the reason and where each one stands.',
      body: 'Each line is one report: the reason the person chose, its status (pending, reviewing, resolved or dismissed) and when it came in. Open a report to review it and act on it on the Moderation page. An empty card means nobody has reported the item.',
    },
    'open-reports': {
      label: 'Open reports',
      tip: 'How many reports about this item still wait for a decision.',
      body: 'The number of reports that are not resolved or dismissed yet. The tag disappears once every report is handled. Open the item to see the reports, or work through them on the Moderation page.',
    },
    jobs: {
      label: 'Background jobs',
      tip: 'Work the platform does for this item in the background, such as a move, a transfer or a deletion, and how each job went.',
      body: 'Moving, transferring and deleting run as background jobs so the page does not wait. Each job shows its status, its last error in plain words and when it changed. A failed job can be retried and a waiting one canceled, if your role allows it. The page refreshes by itself while a job runs. The Jobs page has every job of this item.',
    },
    audit: {
      label: 'Admin history',
      tip: 'What admins changed on this item, who did it and when, newest first.',
      body: 'Every admin action on the item is kept in the audit log: edits, suspensions, labels, moves, deletions and restores. Each line names the admin and the time, in your time zone. The full log is on the Audit page.',
    },
    deleted: {
      label: 'Deleted',
      tip: 'This was deleted. It can be restored from Recently deleted until it is deleted permanently.',
      body: 'A deleted video or channel is hidden from everyone at once. It stays in Recently deleted for {#30} days, where it can be restored; after that it is deleted permanently with its files, media and search entries.',
    },
    resolution: {
      label: 'Resolution',
      tip: 'One encoded size of the video and how far it got: done, encoding, uploading, waiting or failed.',
      body: 'A video is encoded at several sizes (resolutions) so it plays well on every screen and connection. Each tag is one size. Green is done; encoding and uploading show how far they got; waiting has not started; red failed, and its tooltip says why. Viewers get the sizes that are done.',
    },
    'encode-progress': {
      label: 'Encoding progress',
      tip: 'How much of the video is encoded, as a percentage.',
      body: 'The bar fills as the provider encodes the upload. It stops moving when the encode waits or fails; the status next to it says which. A video plays once at least one size is done.',
    },
    'r2-status': {
      label: 'R2 status',
      tip: 'Whether this video has a copy encoded to our own R2 storage, and how far it got.',
      body: 'Besides Bunny, a video can be encoded to R2, our own storage, and played from there. Not transcoded: there is no R2 copy, Bunny plays it. Queued and Transcoding: the copy is on its way, with a percentage. Ready: R2 can play it. Failed or Canceled: there is no usable R2 copy; transcode it again from the video page.',
    },
    'missing-language': {
      label: 'Language missing',
      tip: 'This row has no text in this language yet.',
      body: 'Names and descriptions are kept in English and Arabic. Rows saved before both were required can lack one. Fill it in by hand, or use Translate missing to draft the translations for review.',
    },
    'translate-missing': {
      label: 'Review the translations',
      tip: 'Machine translations of the missing languages. Nothing is saved until you save.',
      body: 'Edit any of them, then save. Quran text is never machine-translated, and texts that got no answer are left for you to fill by hand.',
    },
  },
};

export default content;
