/** Card and sign help for the Channels pages, English (`channels.*` in lib/help/ids.ts); channels.ar.ts has the same keys. */
const channels = {
  area: {
    title: 'Channels',
    intro: 'Every channel: its state, its numbers, its design, and what admins can change on it.',
  },
  items: {
    suspended: {
      label: 'Suspended',
      tip: 'An admin suspended this channel. It and its videos are hidden from everyone but the owner, and it cannot publish.',
      body: 'Suspending is a moderation step in the Moderation card. The owner sees a notice with the reason. Unsuspend the channel to show it and its videos again.',
    },
    verified: {
      label: 'Verified',
      tip: 'The channel has the verified label: a badge saying it is a scholar or an institution.',
      body: 'Admins grant, change and remove the label in the Moderation card, with a reason that only admins see. The badge shows on the channel, its videos and in search. It says who the channel is; it is not an endorsement of every video.',
    },
    main: {
      label: 'Main channel',
      tip: 'This is its owner’s main channel.',
      body: 'An owner can have several channels; the main one comes first in their list of channels. The tag says nothing about the channel’s content.',
    },
    private: {
      label: 'Private',
      tip: 'The owner made this channel private. Only they, its team and admins can see it.',
      body: 'A private channel and its pages are not shown to the public. The owner sets it in their channel settings.',
    },
    stats: {
      label: 'Channel numbers',
      tip: 'How many videos, subscribers, views and playlists the channel has.',
      body: 'Large counts are shortened to thousands or millions.',
    },
    collaborations: {
      label: 'Collaborations',
      tip: 'Videos of other channels this channel is named on, and the channels it invited.',
      body: 'Remove a credit here or on the video’s page. Both channels are told, with your reason.',
    },
    design: {
      label: 'Design',
      tip: 'The design the owner published for the channel pages: theme, light or dark modes, colour and fonts.',
      body: 'Shows the published design, the readability checks of its colours, the last publish and earlier versions. If a design is unreadable or breaks the rules, reset it to the site design: the owner keeps their draft and versions, sees your reason and can publish again.',
    },
    'design-colour': {
      label: 'Design colour',
      tip: 'A colour of the channel design. The tooltip gives its code.',
      body: 'The square shows the colour itself. In the readability checks, each line is a text colour on a background colour and their contrast; a cross means the pair is too hard to read.',
    },
    'design-job': {
      label: 'Last publish',
      tip: 'How the last publish of the design went: Queued, Running, Done or Failed.',
      body: 'Publishing a design runs as a background job. If it failed, retry it from Background jobs on this page.',
    },
    'design-live': {
      label: 'Live version',
      tip: 'The version of the design that the channel pages show now.',
      body: 'Every publish makes a new version. The live one is marked; the others are kept for the owner.',
    },
    transcribe: {
      label: 'Transcribe',
      tip: 'Starts a transcription for every video of the channel that has no captions, no draft and none in progress.',
      body: 'Check first: it shows how many videos there are, the caption minutes they take and which ones don’t fit in what the owner has left. The minutes come from the owner’s tier and grants. Each video gets a draft that the channel checks and publishes. Retry starts the failed videos again.',
    },
    'transcribe-state': {
      label: 'Transcription state',
      tip: 'Where this video’s transcription is now.',
      body: 'Waiting for budget means the platform’s captions budget for today is spent: it starts on its own tomorrow. A failed one gives its minutes back.',
    },
    edit: {
      label: 'Channel details',
      tip: 'Change the channel’s name and description, in English and Arabic.',
      body: 'One language is enough; fill both for the best result. Each change is kept in the admin history with your name.',
    },
    images: {
      label: 'Images',
      tip: 'Replace the channel’s avatar or cover image.',
      body: 'Choose a JPEG, PNG or WebP image. It replaces the current one for everyone, and the change is kept in the admin history.',
    },
    moderation: {
      label: 'Moderation',
      tip: 'Suspend or unsuspend the channel, and grant or remove the verified label.',
      body: 'Suspending hides the channel and all its videos from the public until you unsuspend it; the owner sees a notice. The verified label needs a reason, kept in its history below the buttons.',
    },
    delete: {
      label: 'Delete',
      tip: 'Hides the channel and every video in it at once. It can be restored from Recently deleted for {#30} days.',
      body: 'Add a reason if you like: it is shown in Recently deleted. After {#30} days the channel is deleted permanently from Bunny, storage, search and notifications.',
    },
    handles: {
      label: 'Handle tools',
      tip: 'Super admins only. Give the channel an official handle, or release its handle.',
      body: 'Giving a handle another channel has gives that channel a new handle and tells its owner. Releasing gives this channel a new handle made from its name. Links to an old handle keep working for a while. A reason is required and kept in the audit log.',
    },
    'move-offers': {
      label: 'Channel offer',
      tip: 'The owner offered this channel to one of its admins. Super admins can stop the offer.',
      body: 'Shows who made the offer, to whom, and when it expires. Stopping it keeps the channel with its owner; both are told the team stopped it, without your reason. Once the offer is accepted the move starts and can’t be stopped.',
    },
    transfer: {
      label: 'Transfer ownership',
      tip: 'Super admins only. Moves the channel, with its videos and playlists, to a new owner.',
      body: 'Pick the new owner and choose what happens to the current owner and the public contact email. Live stream keys are replaced and both owners are told. The transfer runs as a background job; undo it with another transfer.',
    },
    team: {
      label: 'Channel team',
      tip: 'Lists the channel owner, admins, editors, moderators, and open invitations.',
      body: 'Admins can add a user directly as Channel admin, Editor, or Moderator, change a member’s role, remove a member, or cancel a pending invitation. Removing an admin or editor rotates live stream keys, and every change is logged in the audit trail.',
    },
    'team-role': {
      label: 'Team role',
      tip: 'Shows this person’s role on the channel team.',
      body: 'The channel owner keeps full control and can only change via Transfer ownership. Channel admins, editors, and moderators have scoped permissions in Studio.',
    },
  },
};

export default channels;
