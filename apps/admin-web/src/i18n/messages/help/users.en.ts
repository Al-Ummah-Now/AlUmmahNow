/** Card and sign help for a user's page, English (`users.*` in lib/help/ids.ts); users.ar.ts has the same keys. */
const users = {
  area: {
    title: 'Users',
    intro: 'The people on Al Ummah Now videos: their profile, what they have made, their channels, and what they may do.',
  },
  items: {
    profile: {
      label: 'Profile',
      tip: 'Their display name and user name on the videos profile.',
      body: 'Changes here are saved on the videos profile. Their sign-in account is managed by Auth, not here.',
    },
    access: {
      label: 'Videos access',
      tip: 'Ban them on videos, lift a ban, or delete their videos data.',
      body: 'A banned user can still watch, but cannot post, comment, upload or use their profile, and their channels and videos are hidden. Deleting their videos data hides it at once and can be undone from Recently deleted for a while. None of this touches their sign-in account.',
    },
    counts: {
      label: 'Activity',
      tip: 'How many channels, videos, playlists, comments and subscriptions they have, with their account id, time zone and join date.',
      body: 'A number that has a list opens it: their channels, videos, playlists or comments.',
    },
    channels: {
      label: 'Channels owned',
      tip: 'The channels this person owns, with their suspended and verified tags.',
      body: 'Open a channel to manage it. Channels they only manage or edit for someone else are not listed here.',
    },
    banned: {
      label: 'Banned',
      tip: 'This user is banned on videos: they can watch, but cannot post, comment or upload.',
      body: 'Their channels and videos are hidden while the ban lasts. Lift it from Videos access on their page.',
    },
    'profile-deleted': {
      label: 'Profile deleted',
      tip: 'Their videos data was deleted. Their sign-in account still exists.',
      body: 'A user whose data was deleted keeps any ban, so they cannot start a new profile while it lasts.',
    },
    'agent-access': {
      label: 'Agent access',
      tip: 'Whether this person may connect AI assistants and use the aun command line.',
      body: 'Their tier decides unless an admin allows or turns it off for them here. The Agent access feature must be on too.',
    },
    'agent-allowed': {
      label: 'Agent access',
      tip: 'Whether they may use agents now, and why: their tier, an admin, or being a super admin.',
      body: 'The line next to it gives the reason, and their limits on requests a minute and changes a day across all their assistants.',
    },
  },
};

export default users;
