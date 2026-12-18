/** Card and sign help for Analytics › Site visits, English (`site-visits.*` in lib/help/ids.ts); site-visits.ar.ts has the same keys. */
const siteVisits = {
  area: {
    title: 'Site visits',
    intro: 'Visits to the videos site, counted on our servers without cookies and kept as daily totals only. Days are UTC.',
  },
  items: {
    automated: {
      label: 'Automated traffic',
      tip: 'Rapid page loads excluded from the visit count.',
      body: 'This tile appears when the selected period includes rapid loads classified as automated. The visit total and daily average exclude them.',
    },
    total: {
      label: 'Visits in the period',
      tip: 'How many visits the videos site had in the chosen period. A visit is someone opening the site in a new tab.',
      body: 'The dates under the number are the period, in UTC. Nothing here identifies a visitor.',
    },
    average: {
      label: 'Average per day',
      tip: 'The visits in the period divided by its days, rounded.',
      body: 'Compare it with the busiest day to see whether one day stood out.',
    },
    busiest: {
      label: 'Busiest day',
      tip: 'The day with the most visits in the period, and how many it had.',
      body: 'A day well above the average often follows a share on social networks or a link from another website; the sources below say which.',
    },
    chart: {
      label: 'Visits per day',
      tip: 'Visits on each day of the period. Point at a day, or move along with the arrow keys, to see its number.',
      body: 'Each point is one day’s visits. “Show the numbers” lists every day and its visits as a table, which is easier to read with a screen reader or to copy.',
    },
    sources: {
      label: 'Where visits came from',
      tip: 'Visits by where they came from: search, social networks, AI assistants, other websites, or direct.',
      body: 'The groups are search engines, social networks, AI assistants, Al Ummah Now’s own sites, other websites, and direct visits with no referring website. Search engines and AI assistants are split by name under their group.',
    },
    landing: {
      label: 'Pages visits started on',
      tip: 'The kind of page each visit opened first: home, a watch page, Shorts, a channel and so on.',
      body: 'Only the kind of page is kept, never its address or which video it was. It shows where people start, for example on the home page or straight on a watch page.',
    },
    referrers: {
      label: 'Top referring websites',
      tip: 'The websites whose links brought the most visits.',
      body: 'Each is the website’s name only, never the page that linked.',
    },
    surfaces: {
      label: 'App or site',
      tip: 'Visits by where they came from: the website, an embedded player, or one of the apps.',
      body: 'Counted from the day this collection began, so a long period can start before it.',
    },
    devices: {
      label: 'Device',
      tip: 'Visits by device type: phone, tablet, desktop or TV.',
      body: 'Counted from the day this collection began.',
    },
    countries: {
      label: 'Country',
      tip: 'Visits by country, the biggest first; the rest are grouped as other countries.',
      body: 'The country is the one Cloudflare gives for the visit’s connection. Counted from the day this collection began.',
    },
    campaigns: {
      label: 'Campaigns (utm_source)',
      tip: 'Visits from campaign links, by their utm_source.',
      body: 'A link with utm_source shows here under that name; small ones are grouped as other campaigns.',
    },
    share: {
      label: 'Share of visits',
      tip: 'This row’s share of all the visits in the period, as a bar.',
      body: 'The percentage beside it is the same share as a number.',
    },
  },
};

export default siteVisits;
