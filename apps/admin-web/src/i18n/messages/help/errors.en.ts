/**
 * Card and sign help for Errors, English. One entry per id in lib/help/ids.ts (`errors.*`);
 * errors.ar.ts has the same keys.
 */
const errors = {
  area: {
    title: 'Errors',
    intro: 'What went wrong across the videos apps, grouped by cause, and the failures that need an admin: what each card shows and what its tags mean.',
  },
  items: {
    status: {
      label: 'Error status',
      tip: 'New: nobody has looked yet. Acknowledged: someone is on it. Resolved: fixed. Ignored: not worth fixing.',
      body: 'Every error group has a status. New (red): it appeared and nobody has looked. Acknowledged: an admin knows about it. Resolved: marked fixed; it opens again if it happens in a newer release. Ignored: it is known and left alone. Resolved and ignored groups move to the History tab, with who did it.',
    },
    test: {
      label: 'Test',
      tip: 'This group comes from a release test run, not from real people. It can be deleted.',
      body: 'The end-to-end tests that run before every release make some errors on purpose. Their groups carry this tag so they never hide a real problem, and an admin can delete them.',
    },
    quiet: {
      label: 'Quiet',
      tip: 'No events for {#7} days. Not counted in the badge; it resolves itself once a newer release has run without it.',
      body: 'A group that has not happened for a week is quiet. It stays in the list, greyed, so you can still read it, but the Errors badge no longer counts it. When a newer release has run for a while without it, it is resolved automatically.',
    },
    sparkline: {
      label: 'Last {#14} days',
      tip: 'How often this error happened each day over the last {#14} days, oldest first.',
      body: 'A small line of the daily count, so you can see at a glance whether an error is new, steady or fading. The number of occurrences is in the tooltip; the group page has the hour-by-hour chart.',
    },
    facts: {
      label: 'Error facts',
      tip: 'Which app and environment, how often, how many people, when it was first and last seen, and in which releases.',
      body: 'The app and environment the error came from, its occurrences and the people affected, the first and last time it was seen and the release each time, the page or route when there is one, and the release it was resolved in.',
    },
    'needs-action': {
      label: 'Needs action',
      tip: 'The things this error left that need an admin, such as a failed job or an email not sent. Retry or dismiss each one.',
      body: 'When a job gives up for good, the failure lands here with a link to the item. Retry runs it again where that is possible; dismiss closes it when nothing needs doing. Each item shows its status, where it came from, how many attempts were made and the last result.',
    },
    'item-status': {
      label: 'Item status',
      tip: 'Open: needs an admin. Retrying: a retry is running. Resolved: it worked. Dismissed: closed with no action.',
      body: 'Every item that needs action is open until someone retries it or dismisses it. A retry that succeeds resolves it; one that fails leaves it open with the new result.',
    },
    'playback-failures': {
      label: 'Playback failures',
      tip: 'Who could not play this video (real viewers or bots and crawlers) and, for each attempt, the request the player made and what the video CDN answered.',
      body: 'When a player gives up on a video source it records the failed playlist request and the answer: the status, the headers the browser could read, the start of the body and how long it took. A failure the browser could not read (blocked or offline) says so instead of a status. Signed parts of the address are hidden, and no IP addresses or cookies are kept. Only failures seen by real viewers open an item here; bot and crawler failures are listed but stay quiet. The newest {#20} attempts of the last {#30} days are kept for each video.',
    },
    'retry-result': {
      label: 'Last result',
      tip: 'What happened the last time this was tried. The tooltip shows the exact message from the server.',
      body: 'A short reading of the last attempt’s result, with the server’s own wording under it for when you need the detail.',
    },
    occurrences: {
      label: 'Occurrences in the last {#48} hours',
      tip: 'How many times the error happened in each hour of the last {#48} hours, in your time zone.',
      body: 'One bar per hour. Hover, focus or tap a bar for its hour and count; the arrow keys move between hours. The table under the chart has the same figures.',
    },
    timeline: {
      label: 'Hourly bars',
      tip: 'Each bar is one hour; its height is how many times the error happened in it.',
      body: 'The hours run from the axis side, left to right in English and right to left in Arabic, in your time zone.',
    },
    releases: {
      label: 'Releases',
      tip: 'The releases this error happened in, with how often and when it was last seen in each.',
      body: 'A release that no longer shows the error after a fix is a good sign it is fixed. A resolved error that comes back in a later release opens again.',
    },
    stack: {
      label: 'Stack trace',
      tip: 'Where in the code the error happened, from a recent sample.',
      body: 'The stack trace of a stored sample. The first lines are where it was thrown. It is for whoever fixes the code.',
    },
    samples: {
      label: 'Sample events',
      tip: 'A few recent occurrences, with what each one knew: the page, the browser or app, the user and the details sent.',
      body: 'Not every occurrence is stored: a few recent ones are kept as samples. A link from a user’s error report highlights the sample with its reference.',
    },
    activity: {
      label: 'Activity',
      tip: 'Who changed this error’s status, assigned it or left a note, and when.',
      body: 'Every status change, assignment and note, newest first.',
    },
    origins: {
      label: 'Where it came from',
      tip: 'The stored samples counted by the app or client that sent the failing request.',
      body: 'Useful when an error happens only in one app, one client or one version of it.',
    },
    'origin-share': {
      label: 'Share of samples',
      tip: 'How many of the saved samples came from this app or client, as a share of them all.',
      body: 'The bar fills with this origin’s share of the saved samples; the figure beside it gives the count and the percentage. Open the origin to list only its errors.',
    },
    manage: {
      label: 'Manage',
      tip: 'Change the status, assign it to yourself and leave notes for the others.',
      body: 'Acknowledge it when you start, resolve it when it is fixed, ignore it when it is not worth fixing, or reopen it. Assigning tells the others it is yours. Notes are kept in Activity. A test group can be deleted here.',
    },
    'index-rebuilds': {
      label: 'Index rebuilds',
      tip: 'See when each index last ran and follow its progress during a rebuild.',
      body: 'Choose Rebuild and confirm to start a run. If a rebuild is already running, its progress appears here. Open the job to see the run on the Jobs page.',
    },
    'index-rebuild-flag': {
      label: 'Index needs attention',
      tip: 'A check found that this index is out of sync or has yet to be filled.',
      body: 'Read the flag to see which condition was found. Rebuild the index and follow its progress in this row.',
    },
    'admin-lists': {
      label: 'Admin list counts not filled yet',
      tip: 'Admin lists and counts that still take a slower path, because the job that fills their indexes has not finished. Rebuild starts it.',
      body: 'The Creators totals and tier counts, the Community posts list and the video total on the index status page each read their own index once it is filled. Until then they keep their old, slower path. Rebuild queues an admin job that walks the existing data in small steps, and its last status shows under the button. The box goes away once everything is filled; a new database starts filled.',
    },
  },
};

export default errors;
