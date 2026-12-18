/** Card and sign help for the Playlists page, English (`playlists.*` in lib/help/ids.ts); playlists.ar.ts has the same keys. */
const playlists = {
  area: {
    title: 'Playlists',
    intro: 'Every playlist on the site, with its visibility and the channel or account it belongs to.',
  },
  items: {
    visibility: {
      label: 'Visibility',
      tip: 'Public: anyone can find it. Unlisted: only people with the link. Private: only its owner.',
      body: 'The owner chooses the visibility. An unlisted playlist is not listed on the channel or in search, but anyone with its link can open it.',
    },
    personal: {
      label: 'Personal',
      tip: 'This playlist belongs to a person’s account, not to a channel.',
      body: 'A person can make playlists on their own account, with no channel needed. A channel’s playlist shows the channel’s name instead.',
    },
  },
};

export default playlists;
