/** Card and sign help for the Invites pages, English (`invites.*` in lib/help/ids.ts); invites.ar.ts has the same keys. */
const invites = {
  area: {
    title: 'Invites',
    intro: 'People invited by email. Their account is made when you invite them, so they can get a tier and channels before they first sign in.',
  },
  items: {
    new: {
      label: 'Invite creator',
      tip: 'Their email, name and tier, an optional video per language for the email, and how long the link works.',
      body: 'The account is made as soon as you send the invite, and the email goes out within a few seconds. After the link expires they can still sign in with that email; the link is only a shortcut. If some parts could not be done, they are listed here once it is sent.',
    },
    channels: {
      label: 'Channels',
      tip: 'New channels made for them, or existing channels given to them, with the invite.',
      body: 'Giving an existing channel moves it with its videos and playlists to them, and only super admins can do it.',
    },
    status: {
      label: 'Invite status',
      tip: 'Creating account, Invited, Signed in, Link expired, Revoked or Failed.',
      body: 'Signed in means they have used the account. Link expired only ends the shortcut link: they can still sign in with the email. A revoked invite can be restored. Failed means the account could not be made yet: Retry tries again.',
    },
  },
};

export default invites;
