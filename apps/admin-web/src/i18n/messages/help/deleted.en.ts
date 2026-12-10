/** Card and sign help for the Recently deleted page, English (`deleted.*` in lib/help/ids.ts); deleted.ar.ts has the same keys. */
const deleted = {
  area: {
    title: 'Recently deleted',
    intro: 'Deleted channels, videos, comments, playlists, posts and user data, until they are deleted permanently.',
  },
  items: {
    kind: {
      label: 'Kind',
      tip: 'What was deleted: a channel, video, comment, playlist, community post or user data.',
      body: 'Use Show deleted to keep to one kind. Open an item from its title, where it still has a page.',
    },
    status: {
      label: 'Permanent deletion',
      tip: 'When the item will be deleted for good. Until then it can be restored.',
      body: 'Each item can be restored for {#30} days, and the tag counts the days left. Queued: someone chose Delete permanently now, and the next cleanup, which runs every hour, will remove it. Being deleted: the cleanup is removing its files, media and search entries; it can no longer be restored. If a cleanup fails, it is retried and the number of failures is shown.',
    },
  },
};

export default deleted;
