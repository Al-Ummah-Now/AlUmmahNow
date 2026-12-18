/** Card and sign help for the Dashboard, English (`dashboard.*` in lib/help/ids.ts); dashboard.ar.ts has the same keys. */
const dashboard = {
  area: {
    title: 'Dashboard',
    intro: 'The first page after signing in: the report figures, links to the main tools, and this month’s costs.',
  },
  items: {
    total: {
      label: 'Total reports',
      tip: 'Every report people have sent, whatever its status.',
      body: 'It counts every report on record. The tiles beside it split the same reports by status, plus those from the last day.',
    },
    open: {
      label: 'Open reports',
      tip: 'Reports nobody has decided yet: new ones and ones under review. Shown in amber because they need someone.',
      body: 'A report stays open until a moderator resolves or dismisses it in the Moderation queue.',
    },
    resolved: {
      label: 'Resolved reports',
      tip: 'Reports a moderator acted on, for example by hiding the item or warning its owner. Shown in green.',
      body: 'The report page says which action was taken and who took it.',
    },
    dismissed: {
      label: 'Dismissed reports',
      tip: 'Reports a moderator closed with no action, because nothing broke the rules. Shown in grey.',
      body: 'A dismissed report stays on record, with who dismissed it and when, on its report page.',
    },
    'last-24h': {
      label: 'Reports in the last {#24} hours',
      tip: 'Reports sent in the last {#24} hours, whatever their status now. Shown in blue.',
      body: 'A sudden rise here usually means one item or one channel is drawing many reports.',
    },
    moderation: {
      label: 'Moderation queue',
      tip: 'Open the Moderation queue to review reported videos, channels, comments and people.',
      body: 'The tag under it says how many reports are still open.',
    },
    'open-reports': {
      label: 'Open count',
      tip: 'How many reports are waiting for a decision. It shows only while there is at least one.',
      body: 'It is the same number as the Open tile above. The card’s title opens the Moderation Queue, where you go through those reports and decide each one.',
    },
    translations: {
      label: 'Translations',
      tip: 'Open Translations to edit the site’s words in English and Arabic.',
      body: 'Texts are grouped by section of the site, and each has its English and Arabic side by side.',
    },
    languages: {
      label: 'Languages',
      tip: 'The two languages the site is translated into: English and Arabic.',
      body: 'Every word on the site has an English and an Arabic version.',
    },
    indices: {
      label: 'Video indices',
      tip: 'Open the video indices to see how fresh each section’s list of videos is: recent, trending and popular.',
      body: 'Each list is rebuilt on a schedule. A stale one means the section it feeds may show an older list.',
    },
    costs: {
      label: 'Costs this month',
      tip: 'This month’s spend so far, the monthly budget, the forecast for the month, the biggest costs, and any free allowance nearly used up.',
      body: 'An allowance shows here once it is {#70}% used. The heading opens the Costs page, which has the details.',
    },
  },
};

export default dashboard;
