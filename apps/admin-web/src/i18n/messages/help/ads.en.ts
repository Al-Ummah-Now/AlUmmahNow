/** Card and sign help for Ads, English. */
const ads = {
  area: {
    title: 'Ads',
    intro: 'Our own quiet cards on Home and the video page: who they are for, what they say, where and when they show, and who approved them.',
  },
  items: {
    show: {
      label: 'Show ads',
      tip: 'The one switch for every ad. Off stops them all within about a minute; campaigns and their results are kept.',
      body: 'It is the same switch as Ads on the Features page. Paying members never see ads, whatever it says. A page that is already open keeps its ad until it is reloaded.',
    },
    status: {
      label: 'What a campaign is doing',
      tip: 'Draft, waiting for approval, approved but not started, showing, stopped or ended.',
      body: 'Green shows now and blue starts on its first day. Yellow waits for another admin. Red was stopped, and needs a new approval to show again. Showing also needs Show ads and the platform to be on.',
    },
    words: {
      label: 'Sponsor and words',
      tip: 'What the card says, in each language, and the page it opens. Plain and true, with no pressure to buy or give.',
      body: 'The link is opened when you save: it has to be a secure address that stays on the sponsor’s own site. The picture is cropped to the card’s shape. Describe it for people who can’t see it.',
    },
    where: {
      label: 'Where and when',
      tip: 'The places, languages, platforms and days of the campaign.',
      body: 'One page shows one ad at most. When several campaigns fit, one is picked at random, and How often makes a campaign come up more. Days are whole days in US Eastern time.',
    },
    preview: {
      label: 'Preview',
      tip: 'The card as people see it on a phone, in each language you chose.',
      body: 'It changes while you write. Save draft keeps the campaign for later. Send for approval saves it and asks another admin to read it.',
    },
    campaign: {
      label: 'A version of a campaign',
      tip: 'The card in each language, who paid, what it opens, where and when.',
      body: 'Every edit makes a new version. The approved version keeps showing until another admin approves the new one, so people never see words that nobody checked. Whoever wrote a part of an ad can’t approve it.',
    },
    'sponsor-kind': {
      label: 'Kind of sponsor',
      tip: 'Sponsor: an organization we agreed with. Our own: our apps and pages, which carry the same Ad label.',
      body: 'Only our own ads may open an app store, and only our apps’ pages there. Everything else has to stay on the sponsor’s own site.',
    },
    'sponsor-refused': {
      label: 'Refused sponsor',
      tip: 'We no longer take ads from this sponsor.',
      body: 'None of its ads show, and no new ad can be written for it. The reason is in the tooltip and in the history. It can be accepted again from this list.',
    },
    platforms: {
      label: 'Website and apps',
      tip: 'The platforms that get ads while Show ads is on.',
      body: 'A platform that waits for its app store can’t be turned on. Turning one off stops its ads within about a minute and leaves the others as they are.',
    },
    exclusions: {
      label: 'Videos and channels without ads',
      tip: 'No ad shows beside these videos, nor beside any video of these channels.',
      body: 'Some videos never have ads anyway: Quran recitation, tafsir, khutbahs, children’s, news, live, Shorts, age-restricted and reported ones. Use this list for what those rules can’t know.',
    },
    refused: {
      label: 'What we refuse',
      tip: 'The owner’s list of what no ad may be for, show or say. It is checked at every approval.',
      body: 'When two admins disagree, or something is not on the list, the owner decides and the list is updated.',
    },
    history: {
      label: 'History',
      tip: 'The latest changes to ads, with who made each one and when.',
      body: 'The audit log keeps the same changes with every other admin action.',
    },
  },
};

export default ads;
