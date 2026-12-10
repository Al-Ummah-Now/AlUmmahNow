/** Card and sign help for Discovery, English (`discovery.*` in lib/help/ids.ts); discovery.ar.ts has the same keys. */
const discovery = {
  area: {
    title: 'Discovery',
    intro: 'What the home page, Trending, Popular and Explore show, and in what order. Lists are ranked every hour; pins and exclusions apply within minutes.',
  },
  items: {
    ranking: {
      label: 'Ranking',
      tip: 'When the lists were last ranked, how many videos can be listed, and what each list shows now. Rank now runs it at once.',
      body: 'Ranking runs every hour on its own. A list with too few viewers yet shows another list instead, and says which.',
    },
    'fallback-list': {
      label: 'List shown instead',
      tip: 'This list has too few viewers yet, so it shows the named list instead, for example New this week in place of Trending today.',
      body: 'It switches back on its own once enough people watch; nothing needs to be done here. Lists are ranked every hour.',
    },
    'home-rails': {
      label: 'Home page rails',
      tip: 'The order of the rails on the home page, and which are shown. A rail with too few videos is left out on its own.',
      body: 'Move a rail with its arrows, or with Alt and the up or down arrow. Keep at least one rail shown.',
    },
    'rail-state': {
      label: 'Shown or hidden',
      tip: 'Shown: the rail is on the home page. Hidden: it is turned off here.',
      body: 'A shown rail with too few videos still stays off the home page until it has enough.',
    },
    pins: {
      label: 'Pinned',
      tip: 'Videos and channels pinned to a place in a list. A pinned channel puts its best video there and ranks the channel higher everywhere.',
      body: 'A pin can start and end on set dates. Without pins the lists are ranked on their own.',
    },
    'pin-state': {
      label: 'Pin state',
      tip: 'Active: in the list now. Scheduled: its start date is still ahead. Ended: its end date has passed.',
      body: 'A scheduled pin joins the list on its start date and an ended one leaves it on its end date, with no one doing anything. An ended pin stays here until someone unpins it.',
    },
    'pin-add': {
      label: 'Pin a video or channel',
      tip: 'Choose the list, a video or channel, and its place. The first place is the top of the list.',
      body: 'Start and end dates are optional. A note tells other admins why it is pinned.',
    },
    exclusions: {
      label: 'Kept off the lists',
      tip: 'Videos and channels that never appear in Trending, Popular, New, Explore or the home rails.',
      body: 'Search, channel pages and links to them still work. Allow again puts one back in the lists.',
    },
    'exclusion-add': {
      label: 'Keep a video or channel off the lists',
      tip: 'Choose a video or channel to keep off every list, with an optional reason.',
      body: 'It never appears in Trending, Popular, New, Explore or the home rails; search, channel pages and links still work. The lists update within minutes.',
    },
    preview: {
      label: 'Preview a list',
      tip: 'The first videos of a list as viewers see them, for everyone, one language or one category.',
      body: 'Each video says why it is there: pinned, its viewers, new, or quality and freshness.',
    },
    position: {
      label: 'Place in the list',
      tip: 'Where this video sits in the list, {#1} being the first.',
      body: 'Pins take their place first; the ranking fills the rest.',
    },
    reason: {
      label: 'Why it is here',
      tip: 'Why the video is in the list: pinned, its viewers this week, viewers overall, new, quality and freshness, or a top pick.',
      body: 'Pinned videos are highlighted in the accent colour. The reason helps you see why a video ranks where it does before you pin it or keep it off the lists.',
    },
    featured: {
      label: 'Featured video',
      tip: 'The big video at the top of Home and Explore. Pin one for an audience, or let the site pick a recent, well-made video.',
      body: 'Showing now says what each kind of viewer sees at the moment, in each language.',
    },
    'featured-source': {
      label: 'Where it came from',
      tip: 'Your pin, the automatic pick, or the newest video when nothing else applies.',
      body: 'Your pin is highlighted in the accent colour. The automatic pick shows when no pin applies to a viewer, and the newest video only when there is no automatic pick either.',
    },
    'featured-pin-state': {
      label: 'Featured pin state',
      tip: 'Live: showing to its audience now. Scheduled: starts later. Expired: its end date has passed. Unavailable: the video is not public now.',
      body: 'An unavailable pin is skipped, and comes back on its own if the video is published again.',
    },
    'featured-pin-add': {
      label: 'Pin a featured video',
      tip: 'Choose a published video, who sees it, their site language and a priority. The highest live pin for a viewer wins.',
      body: 'Ties go to the newest pin. Pinning switches the place to Manual. A pin can have an end date; when no pin applies to a viewer, the automatic pick shows instead.',
    },
    'featured-never-add': {
      label: 'Never feature automatically',
      tip: 'Add a video the automatic pick must skip on Home and Explore.',
      body: 'You can still pin it by hand. Remove it from this list and it can be featured automatically again.',
    },
    history: {
      label: 'Latest changes',
      tip: 'The latest changes to Discovery: pins, exclusions, home rails and the featured video, with who made each.',
      body: 'Each line says what changed, when and who changed it. The audit log has the full history.',
    },
  },
};

export default discovery;
