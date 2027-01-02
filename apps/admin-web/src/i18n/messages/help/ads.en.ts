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
      body: 'One that waits is read by another admin. An approved one starts on its first day. A stopped one needs a new approval to show again. Showing also needs Show ads and the platform to be on.',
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
    results: {
      label: 'Results of a campaign',
      tip: 'How often its ads were shown and opened, over all its versions, with today so far.',
      body: 'Shown: at least half of the card was on screen for one second. Opened: its link was pressed. Each counts once at most when a page is opened. The numbers are “about”: each minute we count only so many from one internet connection, which makes them hard to raise but not impossible, and a busy place that shares one is counted too low. Each night we compare the last days with the ad’s usual day and with how often the website’s pages were opened. A day far above them is named here and on the Errors page, and so is a high number with nothing to compare it with yet; the numbers stay as counted. Days whose counts could not be read are named too, and are never shown as zero. Nothing about the person is kept, so different people are never counted. A TV can’t tell us who opened the ad, and says “not measured”. The list of campaigns has the numbers up to last night.',
    },
    'shown-per-day': {
      label: 'Shown per day',
      tip: 'One point for each US Eastern day. A gap is a day without counts.',
      body: 'A star marks an estimated day: when it is very busy only a part is counted and the rest is worked out from it. “So far” marks a day that is not over, or that the night has not added up yet.',
    },
    report: {
      label: 'Report for the sponsor',
      tip: 'One page in English or Arabic, to print, save as PDF, or open in a spreadsheet.',
      body: 'It has the sponsor, the dates, and the numbers by day, place, language and app, with what they mean. Shown and opened say “about”. Days whose counts are missing are named, and a day far above the ad’s other days is marked. The number of reports from people is in it, never who sent them or what they wrote. When an ad was opened fewer than {#10} times it says so without the number. Nothing is sent from here: you send the file.',
    },
  },
};

export default ads;
