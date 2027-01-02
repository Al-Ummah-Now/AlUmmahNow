/**
 * Card and sign help (owner rule 2026-12-09), English: the "!" on every card and the tooltip on every
 * tag, icon, colour, bar and chart. One entry per help id (lib/help/ids.ts): `label` names it, `tip` is
 * the tooltip (one or two plain sentences, the short version of `body`), `body` is its section of the
 * admin guide (/help/<area>#<name>). help.ar.ts has the same keys. These texts move to the wiki with
 * the new admin help; the ids stay.
 */
import errors from './help/errors.en';
import moderation from './help/moderation.en';
import reviewAlerts from './help/review-alerts.en';
import comments from './help/comments.en';
import community from './help/community.en';
import contact from './help/contact.en';
import approvals from './help/approvals.en';
import audit from './help/audit.en';
import authRequests from './help/auth-requests.en';
import categorySuggestions from './help/category-suggestions.en';
import contentHelp from './help/content.en';
import videosHelp from './help/videos.en';
import channelsHelp from './help/channels.en';
import playlistsHelp from './help/playlists.en';
import importsHelp from './help/imports.en';
import deletedHelp from './help/deleted.en';
import mediaHelp from './help/media.en';
import liveStreamingHelp from './help/live-streaming.en';
import captionsHelp from './help/captions.en';
import categoriesHelp from './help/categories.en';
import translationsHelp from './help/translations.en';
import usersHelp from './help/users.en';
import invitesHelp from './help/invites.en';
import tiersHelp from './help/tiers.en';
import tierRequestsHelp from './help/tier-requests.en';
import emailsHelp from './help/emails.en';
import platformSettingsHelp from './help/platform-settings.en';
import siteThemeHelp from './help/site-theme.en';
import appConfigHelp from './help/app-config.en';
import featuresHelp from './help/features.en';
import paymentsHelp from './help/payments.en';
import ageRulesHelp from './help/age-rules.en';
import releaseNotesHelp from './help/release-notes.en';
import notificationsHelp from './help/notifications.en';
import profileEmailsHelp from './help/profile-emails.en';
import dashboardHelp from './help/dashboard.en';
import webVitalsHelp from './help/web-vitals.en';
import siteVisitsHelp from './help/site-visits.en';
import adsHelp from './help/ads.en';
import discoveryHelp from './help/discovery.en';
import mobileAppsHelp from './help/mobile-apps.en';
import newsletterHelp from './help/newsletter.en';
import socialHelp from './help/social.en';
import statusHelp from './help/status.en';
import sitesHelp from './help/sites.en';

const help = {
  ui: {
    itemCount: '{count, plural, one {# card or sign} other {# cards and signs}}',
    cardLabel: 'About this card: {label}',
    cardsTitle: 'Cards and signs on this page',
    cardsIntro: 'What each card, tag, colour, bar and chart on the page shows, and how to read it. The “!” on a card opens its short version.',
    kinds: { card: 'Card', badge: 'Tag', icon: 'Icon', colour: 'Colour', bar: 'Bar', chart: 'Chart' },
    openPage: 'Open the page',
    chartKeys: 'Arrow keys move between days',
    total: 'Total: {value}',
    ofTotal: '{value} of {total}',
  },
  areas: {
    costs: {
      title: 'Costs',
      intro: 'What the platform costs this month against the monthly budget, where it goes, what drives it, the alerts and the keys that collect it. Every figure says whether it is final, measured or an estimate.',
    },
    operations: {
      title: 'Operations',
      intro: 'How the platform is running: requests, errors, CPU, database and queue health per environment, database capacity, background jobs, captions jobs, bot protection and agent access.',
    },
    moderation: moderation.area,
    errors: errors.area,
    'review-alerts': reviewAlerts.area,
    comments: comments.area,
    community: community.area,
    contact: contact.area,
    approvals: approvals.area,
    audit: audit.area,
    'auth-requests': authRequests.area,
    'category-suggestions': categorySuggestions.area,
    content: contentHelp.area,
    videos: videosHelp.area,
    channels: channelsHelp.area,
    playlists: playlistsHelp.area,
    imports: importsHelp.area,
    deleted: deletedHelp.area,
    media: mediaHelp.area,
    'live-streaming': liveStreamingHelp.area,
    captions: captionsHelp.area,
    categories: categoriesHelp.area,
    translations: translationsHelp.area,
    users: usersHelp.area,
    invites: invitesHelp.area,
    tiers: tiersHelp.area,
    'tier-requests': tierRequestsHelp.area,
    emails: emailsHelp.area,
    'platform-settings': platformSettingsHelp.area,
    'site-theme': siteThemeHelp.area,
    'app-config': appConfigHelp.area,
    features: featuresHelp.area,
    payments: paymentsHelp.area,
    'age-rules': ageRulesHelp.area,
    'release-notes': releaseNotesHelp.area,
    notifications: notificationsHelp.area,
    'profile-emails': profileEmailsHelp.area,
    dashboard: dashboardHelp.area,
    'web-vitals': webVitalsHelp.area,
    'site-visits': siteVisitsHelp.area,
    discovery: discoveryHelp.area,
    ads: adsHelp.area,
    'mobile-apps': mobileAppsHelp.area,
    newsletter: newsletterHelp.area,
    social: socialHelp.area,
    status: statusHelp.area,
    sites: sitesHelp.area,
  },
  items: {
    costs: {
      'collector-jobs': {
        label: 'Cost collection jobs',
        tip: 'See the latest run of each job that collects cost data.',
        body: 'Each row shows the latest run and its status. A super admin can start a new run from the row.',
      },
      'collector-progress': {
        label: 'Collection progress',
        tip: 'The bar shows how many days the job has processed.',
        body: 'Compare the number of days processed with the total days in this run. The bar fills as the job processes each day.',
      },
      'unread-days': {
        label: 'Days missing from the total',
        tip: 'The figure covers only the days the collector could read.',
        body: 'The badge lists the dates missing from the figure. Costs for those dates are unknown until collection succeeds.',
      },
      'data-age': {
        label: 'Data age',
        tip: 'When the cost collector last read the providers. Green is fresh; amber means the figures are over two hours old or Cloudflare refused the token.',
        body: 'The collector reads Cloudflare, Bunny, Resend and the other sources every hour. This tag says when it last succeeded, in your time zone. Green: the figures are current. Amber: the last good read is more than two hours old, or Cloudflare refuses the collector’s token, so the Cloudflare figures are missing rather than zero. Check the banner under the header for what to fix.',
      },
      'banner-icon': {
        label: 'Warning banners',
        tip: 'Something stops costs from being complete: a missing or refused Cloudflare token, or no monthly budget yet. The banner says what to do.',
        body: 'A banner with a key or warning icon sits under the header when costs cannot be complete. A key: Cloudflare has no token, or refuses the one it has (it needs Account Analytics Read), so Cloudflare costs are missing. A warning triangle: no monthly budget is set, so budget alerts stay quiet. Super admins get a button that goes straight to the fix.',
      },
      budget: {
        label: 'Budget',
        tip: 'This month’s spend from every source against the monthly budget, with the month-end forecast and the open cost alerts.',
        body: 'The large figure is what the month has cost so far: Cloudflare as billed (after the account’s included usage), Bunny, Resend, Workers AI, containers, the plan and the fixed costs. The bar compares it with the monthly budget; the striped part is the forecast to the month’s end. The tiles under it break the month down, “Where it goes” splits it by source, and “Open cost alerts” lists the alerts that are open now. The budget and its alert levels are set under Alerts by a super admin.',
      },
      'budget-meter': {
        label: 'Budget bar',
        tip: 'The solid part is spent so far, the striped part is the forecast to month end, the marks are the alert levels. Amber past {#50}%, red past {#80}%.',
        body: 'The bar runs from nothing to the monthly budget. The solid fill is the month’s spend so far; the striped fill behind it is where the forecast says the month will end. The thin marks are the budget alert levels (for example {#50}%, {#80}% and {#100}%). Colour: the accent colour under {#50}% of the budget, amber from {#50}%, red from {#80}% and over the budget. The spent part and the forecast part each take their own colour, so a forecast that will pass the budget shows red before the spend does.',
      },
      spent: {
        label: 'Spent so far',
        tip: 'Everything the platform has cost since the first of the month, with its share of the budget.',
        body: 'The month to date from every source, the same figure as the large one above the bar. Its colour follows the budget bar: amber or red once it passes an alert level. Under it: the share of the monthly budget it is, when a budget is set.',
      },
      forecast: {
        label: 'Month-end forecast',
        tip: 'Where the month will end at the recent daily rate. The line under it is a straight-line forecast from the month so far.',
        body: 'The forecast is the month so far plus the last full week’s daily average for the days left, without one-time bursts. “Straight line” under it spreads the month so far evenly over the whole month instead, once a week of it has passed. Amber or red means the forecast passes a budget alert level.',
      },
      idle: {
        label: 'Projected idle cost',
        tip: 'What a month would cost with nobody on the platform, against the idle target. Green is under the target, red over it.',
        body: 'Idle is the floor the platform pays even when quiet: each Cloudflare meter at its quietest day of the last week, billed after the included usage, plus the plan and the fixed costs. The line under the figure says whether it is under or over the target and by how much (green under, red over), and how much of it is Cloudflare in each environment.',
      },
      left: {
        label: 'Budget left',
        tip: 'How much of the monthly budget is still unspent this month. Without a budget it says so and links to set one.',
        body: 'The monthly budget less the month so far, never below zero. When no budget is set the tile reads “Not set” in amber; super admins get a link to Alerts to set it.',
      },
      parts: {
        label: 'Where it goes',
        tip: 'The month’s spend split by source: each colour is one source, its width its share. Under each: so far, projected, and its idle month.',
        body: 'The bar splits the month to date by source: Cloudflare (as billed), Bunny, containers, AI, Resend, the Workers plan and the fixed costs. Each source keeps its colour everywhere on Costs. Under the bar, per source: spent so far, the month-end projection and what that source costs in an idle month.',
      },
      'alert-colour': {
        label: 'Open alert colour',
        tip: 'Red: a budget or allowance alert is open. Amber: a spending jump. Each stays open until spend falls back.',
        body: 'Each open cost alert has a dot. Red is a budget level, a projected overrun or an included allowance passed. Amber is a jump: a resource or an environment spent much more than its usual day. Alerts open and close on their own; the Errors page lists them with their history.',
      },
      ledger: {
        label: 'Costs by vendor',
        tip: 'Every vendor and product with this month’s figure, each day, and its provenance: Final, Measured, Estimate or No access.',
        body: 'The ledger lists every vendor and product the platform pays for. Pick a vendor or product above to see only it. The three tiles total the month, today and the projection; the bars show each day coloured by provenance; the table lists each line; “Usage against the allowances” shows each meter against what is included. Provenance: Final is the provider’s closed figure, Measured is its figure so far, Estimate is our own count at list price, No access means nothing could be read.',
      },
      'ledger-mtd': {
        label: 'Month to date',
        tip: 'The month so far for the vendors shown, with the provenance of the weakest figure in it.',
        body: 'The sum of every line shown since the first of the month. The tag is the least certain provenance among them: one estimated line makes the total an estimate. When an estimate was later replaced by the provider’s figure, the note says what it was.',
      },
      'ledger-today': {
        label: 'Today so far',
        tip: 'What today has cost so far, in UTC. Providers report a day late, so today is usually measured or estimated.',
        body: 'Today’s spend for the vendors shown, by UTC day. Most providers finish a day’s figures after it ends, so today is Measured or Estimate until then.',
      },
      'ledger-projected': {
        label: 'Projected month',
        tip: 'Where the month will end for the vendors shown, at the last full week’s daily rate.',
        body: 'The month so far plus the last full week’s daily average for the days left, without one-time bursts (the notes under it name any burst left out). It is never Final: the month is not over.',
      },
      provenance: {
        label: 'Provenance',
        tip: 'Final: the provider’s closed figure. Measured: its figure so far. Estimate: our own count at list price. No access: nothing could be read.',
        body: 'Every figure on Costs says where it comes from. Final (green): the provider’s figure for a closed day; it will not change. Measured: the provider’s figure so far, which can still grow. Estimate (amber): our own records at list price, used when the provider has no figure yet. No access (red): the collector could not read the provider, so the figure is unknown, not zero; the notice says which key or permission is missing.',
      },
      'ledger-daily': {
        label: 'Every day of the month',
        tip: 'One bar a day, coloured by provenance; a faded bar is a day still in progress. Hover, focus or tap a bar for its amount.',
        body: 'Each bar is one UTC day of the month for the vendors shown. Its height is the day’s spend, its colour the provenance (the legend under it), and a faded bar is a day that is not over yet. Hover, tap or focus a bar (then use the arrow keys) for the date, the amount and the provenance; the table under it has the same figures.',
      },
      'quota-bar': {
        label: 'Allowance bar',
        tip: 'How much of the meter’s included allowance is used. Amber from {#80}%, red past it: past the allowance the meter bills.',
        body: 'For a meter with an included amount (per month, or per day for Workers AI), the bar fills with what is used. The accent colour is under {#80}%, amber from {#80}%, red past the allowance. On the free plan nothing past a daily limit is billed: requests are refused instead.',
      },
      plans: {
        label: 'Plans',
        tip: 'Whether the account pays for Workers Paid and R2, which decides the plan fee and which allowances apply.',
        body: 'Read from Cloudflare when the token has Billing Read; a super admin’s setting wins over it. Workers Paid has a monthly fee and larger allowances; without it the free plan’s daily limits apply. The tag on each says where the answer came from.',
      },
      'plan-state': {
        label: 'Plan on or off',
        tip: 'Whether this Cloudflare plan is on, and where that answer came from: Cloudflare’s billing or an admin’s setting.',
        body: 'Each plan shows On, Off or Not known. Under it: who set it and when, or that Cloudflare reported it. When the token cannot read billing and no admin has set it, it is Not known and counted as on, so the plan fee is never left out.',
      },
      products: {
        label: 'By product',
        tip: 'Each product this month, its month-end forecast and the last {#7} days against the {#7} before. Cloudflare products at list price.',
        body: 'One row per product: this month so far, the forecast to month end, the last {#7} days, and the change against the {#7} days before (▲ red is up, ▼ green is down). The small bar is the product’s share of the total. Cloudflare is at list price here, so the total is above the billed budget; the line under the table reconciles the two.',
      },
      'share-bar': {
        label: 'Share bar',
        tip: 'The product’s share of this month’s total on this card.',
        body: 'The bar’s length is the product’s share of the card’s total for the month so far; the percentage is next to it.',
      },
      change: {
        label: 'Week change',
        tip: '▲ red: up against the week before. ▼ green: down. – : no change. The percentage is the change’s size.',
        body: 'Compares the last {#7} days with the {#7} before. Up is red because a cost going up is the bad direction; down is green; a dash means no change. The amount is the difference; the percentage in brackets is how big it is against the earlier week. Under Top movers, the monthly impact is that change carried over a month.',
      },
      envs: {
        label: 'By environment',
        tip: 'This month’s Cloudflare spend in production, stage and QA, plus the account-wide sources. Cloudflare at list price.',
        body: 'The bar splits the month by environment, each in its own colour; the tiles give each one’s amount and share. Account-wide holds what is not split by environment: Bunny, Resend, Workers AI, the Workers plan and the fixed costs.',
      },
      'env-total': {
        label: 'Environment total',
        tip: 'One environment’s spend this month and its share of the total.',
        body: 'The month so far for one environment (Cloudflare at list price) or for the account-wide sources, with its share of the card’s total. The swatch is the colour that environment has on every Costs chart.',
      },
      'env-colours': {
        label: 'Environment colours',
        tip: 'Each environment has one colour on every Costs chart and list: production, stage, QA and account-wide.',
        body: 'Production, stage, QA and the account-wide sources each keep one colour across Costs: the bars, the trend chart, the drivers and the containers. The colours are checked to stay apart in every theme, light and dark.',
      },
      'type-colours': {
        label: 'Resource type colours',
        tip: 'Grouped by type, each kind of Cloudflare resource has one colour: Workers, D1, R2, Queues, KV and Durable Objects.',
        body: 'When the trend chart or the drivers are grouped by resource type, each kind of Cloudflare resource keeps one colour: Workers, D1 databases, R2 storage, Queues, KV and Durable Objects. Spend that has no resource type (plans, other providers) is one series of its own colour, so the bars keep their total.',
      },
      'ai-spend': {
        label: 'AI spend by feature',
        tip: 'Today and this month for each AI feature, from our own record of every AI call at the price recorded with it.',
        body: 'One row per feature that calls an AI model (captions, translation, moderation and so on): today, this month, the calls and the Workers AI neurons. It comes from our own log of each call. Workers AI is billed on its Cloudflare line and DeepL as its own vendor, so this is where the money goes rather than a second bill.',
      },
      billing: {
        label: 'Cloudflare account billing',
        tip: 'The whole Cloudflare account’s invoice lines for the billing period, as Cloudflare reports them.',
        body: 'Cloudflare’s own billing view for the account’s current period: each line’s usage, how much of it is billable after the included amount, and its cost. It covers every project on the account, not only {brand}. When the token cannot read billing the card says so.',
      },
      cloudflare: {
        label: 'Calendar-month breakdown',
        tip: 'This month’s Cloudflare usage per invoice line for {brand}, at list price and as billed after the included usage.',
        body: 'Per meter: what our resources used, what the whole account used, the included allowance with how much of it is used, the list price and the projection. Cloudflare bills a line only past the account’s included usage, in whole units, so the billed figure is what the budget counts. The tiles total it.',
      },
      'cf-billed': {
        label: 'Billed so far',
        tip: 'What Cloudflare bills for this month so far, after the account’s included usage. This is what the budget counts.',
        body: 'Our Cloudflare usage this month priced the way Cloudflare bills it: only the part past each meter’s included amount, in whole billing units.',
      },
      'cf-list': {
        label: 'At list price',
        tip: 'The same usage at list price, before any included usage. The breakdowns, trend and drivers use this figure.',
        body: 'Every unit priced at Cloudflare’s list price, as if nothing were included. It is higher than the billed figure; the breakdowns use it so that each product and resource shows its real weight.',
      },
      'cf-projected': {
        label: 'Billed by month end',
        tip: 'Where the billed Cloudflare figure will be at month end at the current rate.',
        body: 'The billed figure projected to the end of the month from the recent daily usage of each meter.',
      },
      'cf-account': {
        label: 'Whole account, billed so far',
        tip: 'The whole Cloudflare account priced the same way, including projects that are not {brand}.',
        body: 'Shown when Cloudflare gave the account’s usage. The line under it is how much of the account’s bill comes from other projects.',
      },
      'allowance-bar': {
        label: 'Allowance used',
        tip: 'How much of the included allowance the month has used. Green under {#80}%, amber from {#80}%, red past it, where the meter starts to bill.',
        body: 'Each meter’s included amount (per month, or per day for per-day meters) against what was used. Green is comfortably under, amber is {#80}% or more, red is past the allowance: from there every unit bills. Far past it the text says how many times over.',
      },
      containers: {
        label: 'Containers',
        tip: 'The video transcoder’s container cost in each environment this month: CPU, memory, disk and egress, at list price.',
        body: 'Each container application this month: CPU as used, memory and disk while an instance runs, and egress (every byte it sends, mostly the renditions it uploads). At list price, before the included usage; the Containers lines of the Cloudflare breakdown are what is billed.',
      },
      'containers-env': {
        label: 'Containers per environment',
        tip: 'One environment’s container cost this month at list price.',
        body: 'The total for every container application in one environment, with the environment’s colour.',
      },
      'trend-views': {
        label: 'Trend views',
        tip: 'Choose the environment and whether the chart groups spend by resource or by resource type. The chart, drivers and movers follow it.',
        body: 'All shows every source with the daily budget line; one environment shows only its Cloudflare resources. By resource keeps each source as a series; By type groups Cloudflare by Workers, D1, R2, queues, KV and Durable Objects.',
      },
      trend: {
        label: 'Daily spend chart',
        tip: 'Each bar is one day, stacked by source in its colour; the dashed red line is the daily share of the budget. Hover, focus or tap a bar for its amounts.',
        body: 'Thirty days of spend on your calendar, ending today. Each bar stacks the day’s sources in their colours, Cloudflare at list price, the other sources as billed or estimated. The dashed red line is the monthly budget spread evenly over the month’s days. Providers report by UTC day, so each bar says which UTC days it holds. Hover, tap or focus a bar (the arrow keys move between days) for its date, each source’s amount and the total; the table under the chart has the same figures.',
      },
      drivers: {
        label: 'Biggest drivers',
        tip: 'The Cloudflare resources that cost the most this month, with their idle cost, their last days and any jump.',
        body: 'Cloudflare resources in every environment at list price, most expensive first, grouped by type or environment. Each shows this month’s cost, its idle cost (what it costs on its quietest day of the last week, per month) and a small chart of its recent days. A red Jump tag means it spent far more than usual on one day.',
      },
      jump: {
        label: 'Jump',
        tip: 'This resource spent much more than its usual day: the amount against its daily baseline. A jump also opens a cost alert.',
        body: 'A jump is a day when a resource or an environment spent well above its baseline (its usual daily spend). The tag gives the day’s amount and the baseline. The size that counts as a jump is set under Alerts; open jumps are listed on the Errors page.',
      },
      spark: {
        label: 'Recent days',
        tip: 'The resource’s daily cost over its last days. Hover, focus or tap for the dates and amounts.',
        body: 'A small bar per day, tallest on the most expensive day. Hover, tap or focus it for every day’s date and amount.',
      },
      movers: {
        label: 'Top movers',
        tip: 'The biggest changes over the last {#7} days against the {#7} before, up and down, with what each means over a month.',
        body: 'Two lists: what went up most and what went down most. Change is the last {#7} days less the {#7} before (▲ red up, ▼ green down); monthly impact carries that change over a month.',
      },
      fixed: {
        label: 'Fixed and other costs',
        tip: 'Costs outside the collected usage, like developer accounts, domains and subscriptions. They count in the budget and the forecast.',
        body: 'Each fixed cost with its amount, how often it is paid and its dates. A yearly amount counts as a twelfth each month between its start and end dates. The two tiles total this month and the month-end projection. Super admins add, change and remove them.',
      },
      'fixed-mtd': {
        label: 'Fixed this month',
        tip: 'The fixed costs counted for this month so far.',
        body: 'The share of every active fixed cost that falls in the month so far.',
      },
      'fixed-projected': {
        label: 'Fixed by month end',
        tip: 'The fixed costs the whole month will count.',
        body: 'Every active fixed cost’s share of this month, as the budget will count it at month end.',
      },
      'my-alerts': {
        label: 'Alert emails',
        tip: 'Which cost alerts you get by email. Nobody gets anything until they opt in, and this only changes your own emails.',
        body: 'Tick the kinds of cost alert you want by email: budget levels, projected overrun, allowances, jumps and the weekly digest. The tag shows the address they go to. Each admin chooses for themselves.',
      },
      'alerts-email': {
        label: 'Alert address',
        tip: 'The email address your cost alerts go to: the one on your admin account.',
        body: 'Alerts go to the email address of the account you are signed in with.',
      },
      thresholds: {
        label: 'Alert settings',
        tip: 'For everyone: the monthly budget, its alert levels, how big a jump must be, and when the weekly digest goes out. Super admins change it.',
        body: 'The monthly budget and the levels (as percentages of it) at which budget alerts open, the idle target, how far over its baseline a day must be to count as a jump, and the weekly digest’s day. A change applies to every admin’s alerts from the next collector run.',
      },
      rates: {
        label: 'Vendor and Cloudflare rates',
        tip: 'The prices every cost estimate uses. When a vendor changes a price, set it here, at once or from the day it takes effect.',
        body: 'Every estimate on Costs and Media › Delivery uses these prices. A scheduled change applies from the start of its UTC day until a later one; changes vendors announced ahead are built in, and a price of your own always wins. Only super admins change them.',
      },
      'rate-changed': {
        label: 'Changed price',
        tip: 'A super admin set this price instead of the built-in one. “Reset to built-in” goes back to the built-in price.',
        body: 'Rates marked Changed use a price a super admin entered instead of the built-in one, in every cost estimate that uses them. “Reset to built-in” removes that price.',
      },
      connection: {
        label: 'Connection',
        tip: 'One key the collector reads costs with. It is encrypted when saved and never shown again: only its last four characters, who set it and when.',
        body: 'Each provider has a card: whether its key is required or optional, its state, which account it reads and when it was last used. Cloudflare is required; without it Cloudflare costs are missing. Keys are tested when saved and can be replaced or removed by super admins.',
      },
      'connection-need': {
        label: 'Required or optional',
        tip: 'Required: costs are incomplete without this key. Optional: without it that vendor’s costs are estimated.',
        body: 'Cloudflare is required. The others are optional: without their key the collector estimates their cost from our own records at list price, labelled Estimate.',
      },
      'connection-status': {
        label: 'Connection state',
        tip: 'Green: a key is saved and in use. Red: the saved key cannot be read and must be set again. Grey (amber for Cloudflare): no key yet.',
        body: 'The state of the provider’s key. Green: a key is saved; the line says who set it and when, with its last four characters. Red: a key is saved but cannot be decrypted, so it must be set again. Not set: grey for an optional provider, amber for Cloudflare, which costs need.',
      },
      'connection-account': {
        label: 'Account',
        tip: 'The Cloudflare account this key reads, shortened. Hover, focus or tap for the full account id.',
        body: 'A Cloudflare key reads one account. The card shows the start and end of that account’s id so two accounts are easy to tell apart; the tooltip shows the whole id.',
      },
      'connection-test': {
        label: 'Last test',
        tip: 'Who saved the key and when, and the result of the last test: a tick when it worked, “!” when it works with gaps, a cross when it failed.',
        body: 'Saving a key tests it at once, and Test again repeats the test. A tick means every reading the Costs page needs worked. “!” means the key works but some listings are missing, named under it. A cross means the provider refused the key or could not be reached: check the key and its permissions.',
      },
    },
    operations: {
      'data-age': {
        label: 'Data age',
        tip: 'When Operations last collected the figures. Amber means the data is stale: the collector has not run recently.',
        body: 'The collector reads Cloudflare analytics every hour. The line says when the shown figures were collected, in your time zone; it turns amber when they are stale.',
      },
      capacity: {
        label: 'Database capacity',
        tip: 'How full the fullest database and the account are against Cloudflare’s limits, and which database reaches {#70}% first.',
        body: 'A summary of the D1 tab: the fullest database with its share of the per-database limit, the whole account against the account limit, and the forecast of which database reaches {#70}% soonest. An amber line means a capacity alert is open on the Errors page.',
      },
      'capacity-fullest': {
        label: 'Fullest database',
        tip: 'The database closest to Cloudflare’s per-database size limit, and its share of it.',
        body: 'The largest share of the per-database limit across all databases, with a bar: the accent colour under {#70}%, amber from {#70}%, red from {#90}%.',
      },
      'capacity-account': {
        label: 'Account storage',
        tip: 'All databases together against Cloudflare’s account storage limit.',
        body: 'The account’s total D1 storage as a share of its limit, with the same colours as the fullest database.',
      },
      'capacity-forecast': {
        label: 'Capacity forecast',
        tip: 'Which database reaches {#70}% of its limit first at its recent growth, and in how many days.',
        body: 'From each database’s growth over recent days. Nothing near means no database is on course to reach {#70}% soon.',
      },
      requests: {
        label: 'Requests',
        tip: 'Worker requests in the chosen environment over the period, with the period before under it.',
        body: 'Every request the environment’s Workers served in the period, from Cloudflare analytics. The line under it is the same count for the period before, to compare at a glance.',
      },
      'error-rate': {
        label: 'Error rate',
        tip: 'The share of Worker requests that ended in an error, now and in the period before.',
        body: 'Errors divided by requests for the environment’s Workers. Both figures use the same precision so small changes are visible.',
      },
      cpu: {
        label: 'CPU time (p99)',
        tip: 'The CPU time {#99}% of Worker requests stay under. A rise means some requests do much more work.',
        body: 'The {#99}th percentile of CPU time per request across the environment’s Workers, in microseconds or milliseconds.',
      },
      'd1-latency': {
        label: 'D1 latency (p99)',
        tip: 'The query time {#99}% of database queries stay under, in milliseconds.',
        body: 'The {#99}th percentile of D1 query duration in the environment. A rise usually means a slow or unindexed query.',
      },
      'worst-queue': {
        label: 'Largest queue backlog',
        tip: 'The queue with the most messages waiting, and how many. Nothing waiting shows a dash.',
        body: 'Each queue’s backlog is the messages not yet consumed. The tile names the worst one; a growing backlog means its consumer cannot keep up.',
      },
      dlq: {
        label: 'Dead-letter messages',
        tip: 'Messages that failed every retry and were set aside. Each needs a look on the Errors page.',
        body: 'Messages in the dead-letter queues of the environment: they failed all their retries. The Errors page lists the failures with a Retry where one exists.',
      },
      alerts: {
        label: 'Open alerts',
        tip: 'Operations alerts open now: which resource, which rule, and since when. They are handled on the Errors page.',
        body: 'Alerts open when a resource passes a rule (for example an error rate or a backlog). Each line gives the resource, the rule and when it opened. The Errors page has the details and closes them.',
      },
      'metric-chart': {
        label: 'Metric chart',
        tip: 'One metric over the chosen range for the environment. Hover, focus or tap a point for its time and value.',
        body: 'Each chart is one metric for the environment over the range, on your time zone. A gap is a time with no data. Hover, tap or focus a point (the arrow keys move between points) for its time and value; the table under the chart has every value.',
      },
      resources: {
        label: 'Resources',
        tip: 'Each resource of this kind with today’s figure and its last {#7} days.',
        body: 'Every resource of the tab’s kind in the environment: today’s value for the main metric and a small chart of the last {#7} days.',
      },
      spark: {
        label: 'Last {#7} days',
        tip: 'The resource’s main metric for each of the last {#7} days. Hover, focus or tap for each day’s value.',
        body: 'One bar per day, tallest on the highest day; a faded bar is a day with no value.',
      },
      databases: {
        label: 'Databases',
        tip: 'Every database against Cloudflare’s limits, its growth and when it would reach {#70}%. Alerts open on the Errors page.',
        body: 'Each D1 database with its size, its share of the per-database limit and its forecast. The account tile shows all of them against the account limit. Alerts open at the set share, and when a database is forecast to reach it within the set days.',
      },
      'databases-account': {
        label: 'Account total',
        tip: 'All databases together against the account’s storage limit.',
        body: 'The total size of every D1 database on the account, as a share of the account limit.',
      },
      'database-size': {
        label: 'Size bar',
        tip: 'The share of Cloudflare’s limit used: amber from {#70}%, red from {#90}%.',
        body: 'The fill is the share of Cloudflare’s limit used. The colour turns amber from {#70}% and red from {#90}%, so a database close to the limit stands out.',
      },
      'd1-limits': {
        label: 'Limits',
        tip: 'Cloudflare’s published D1 size limits, per database and for the account. Change them only if Cloudflare changes them.',
        body: 'The capacity gauges and the capacity alerts measure every database, and the account, against these limits. They are Cloudflare’s published ones, so change them only when Cloudflare announces new limits.',
      },
      'capacity-rules': {
        label: 'Capacity alerts',
        tip: 'When database capacity alerts open: at what share of the limit, and how many days ahead the forecast warns.',
        body: 'The share of the limit that opens an alert and the forecast window. Super admins change them; the limits next to it are Cloudflare’s published ones.',
      },
      'indices-total': {
        label: 'Total videos',
        tip: 'How many videos can be listed and found: every visible video in the search table.',
        body: 'The count of visible videos the site can list and search. The table under it lists the precomputed section indices (recent, popular for each period, trending) with how many videos each holds and when it was last rebuilt.',
      },
      'index-state': {
        label: 'Index state',
        tip: 'Fresh when the index was rebuilt recently; Stale when it is older than its refresh time: recent {#5} minutes, trending {#15}, popular {#30}.',
        body: 'Each section index is rebuilt on a schedule. Stale means its last rebuild is older than its refresh time (recent: {#5} minutes, trending: {#15} minutes, popular: {#30} minutes), so the section it feeds may show an older list. One stale index after a quiet period is normal; several staying stale means the rebuild is failing.',
      },
      'abuse-totals': {
        label: 'Bot protection totals',
        tip: 'Turnstile checks and rate-limit refusals in the period, by kind. Counts only: no addresses, accounts or IPs are kept.',
        body: 'One tile per kind: Turnstile passed, failed, missing or unavailable, rate limited, scripted clients refused, and app writes without attestation refused. The table under it splits them by endpoint.',
      },
      'abuse-total': {
        label: 'Protection count',
        tip: 'How many requests of this kind bot protection saw in the period.',
        body: 'One kind of Turnstile check or refusal, counted over the period at the top of the page.',
      },
      'stalled-job-check': {
        label: 'Stalled-job check',
        tip: 'See how many jobs the last check examined, sent again or stopped.',
        body: 'The check runs every ten minutes. It sends a stalled job again once and marks it as failed if it still makes no progress. Run the check here to see its latest results.',
      },
      'job-status': {
        label: 'Job status',
        tip: 'Where a background job is: queued, running (the dot pulses), done, or failed and waiting for a retry.',
        body: 'Grey: queued or cancelled. Blue with a pulsing dot: running. Green: done. Red: failed; Retry runs it again, and Retry all failed reruns every failed job shown.',
      },
      'caption-spend': {
        label: 'Spent today',
        tip: 'What captions jobs have spent today, against the daily cap.',
        body: 'Transcription and translation spend since midnight UTC (or this month, without a daily cap). Red once it reaches the cap: further jobs wait.',
      },
      'caption-cap': {
        label: 'Caption cap',
        tip: 'The most captions jobs may spend in a day (or a month). Jobs over it wait for the next day.',
        body: 'Set under Captions & translation › Budget. A job that would pass it waits for the next reset.',
      },
      'caption-reset': {
        label: 'Resets',
        tip: 'When the caption budget starts again: midnight UTC, or the first of the month.',
        body: 'Jobs waiting for budget start again from this time.',
      },
      'caption-waiting': {
        label: 'Waiting for budget',
        tip: 'Captions jobs held because today’s budget is spent. They start at the next reset.',
        body: 'The count of jobs waiting for the caption budget. Duplicates can be cancelled with the button under it.',
      },
      'caption-waiting-split': {
        label: 'Waiting, by kind',
        tip: 'The waiting jobs by kind and by who started them. Jobs people start one at a time go first, then bulk runs; automatic and imported jobs go last and use at most part of the budget.',
        body: 'Each line counts the jobs waiting for the caption budget: transcription or translation, started by a person for one video, by a person for several videos or a whole channel (a bulk run), by the automatic captions, or by an admin import. When the budget has room, jobs started one at a time take it first. Bulk runs come next: creators take turns, so one creator’s large run never holds up another’s. Automatic and imported jobs come last and never use more than their share, so the rest stays for people. The cap itself is never passed. Saving a larger budget in Captions & translation starts the waiting jobs at once, people’s first.',
      },
      'caption-duplicates': {
        label: 'Duplicate caption jobs',
        tip: 'Active jobs that repeat another job’s video, language and kind. Cancelling them keeps the oldest and stops paying twice.',
        body: 'A duplicate is an active job (queued, waiting for budget or running) for the same video, language and kind as another. Cancel duplicates, for admins who manage captions, cancels them in one step and keeps the oldest of each; nothing already written is removed.',
      },
      'caption-status': {
        label: 'Captions job status',
        tip: 'Grey queued or cancelled, amber waiting for budget, blue running, green done, red failed.',
        body: 'Each captions job’s state. Waiting for budget means the daily or monthly cap is spent; the job starts by itself at the next reset.',
      },
      'jobs-throughput': {
        label: 'Throughput',
        tip: 'How many jobs ended in the last {#24} hours, succeeded and failed together.',
        body: 'Every background job of the platform that ended in the last {#24} hours counts once for each run. Skipped and cancelled jobs do not count. On a wide screen the line shows the same number hour by hour; point at it for each hour.',
      },
      'jobs-failure-rate': {
        label: 'Failure rate',
        tip: 'The share of the jobs that ended in the last {#24} hours and failed.',
        body: 'Failed jobs and jobs in the DLQ, divided by every job that ended in the last {#24} hours. A job that fails, is retried and then succeeds counts as one failure and one success. Skipped and cancelled jobs do not count.',
      },
      'jobs-oldest-wait': {
        label: 'Oldest wait',
        tip: 'How long the job at the front of the queue has been ready and waiting for a worker.',
        body: 'The job that has waited longest for a worker, and its pipeline. Work that is scheduled for later or held by something else, such as a budget or someone’s choice, is not waiting yet. A wait that keeps growing means the workers of that pipeline are busy or stuck.',
      },
      'jobs-spend': {
        label: 'Spend on jobs today',
        tip: 'What today’s jobs cost, as their providers’ prices estimate it. Today starts at midnight in your time zone.',
        body: 'The estimated cost of the AI, transcoding and translation that jobs used since midnight in your own time zone. It is an estimate from list prices. The Costs page has what was billed.',
      },
      'jobs-pipelines': {
        label: 'Pipelines',
        tip: 'The {#16} families of background work, with what each one is doing now. Press a number to see those jobs.',
        body: 'Each row is one family of work, from transcoding to app releases. Running, Queued, Failed and DLQ count its jobs now; Oldest wait and Spend today are the same figures as above for that family alone. Press a name or a number to filter the list below.',
      },
      'jobs-list': {
        label: 'Live jobs',
        tip: 'Every background job, the latest change first. Open and recent jobs are here for {#30} days after they end.',
        body: 'Filter by pipeline, state, channel and time; the address keeps your filters, so you can share the link. Rows change by themselves. While you read further down the list no row moves, and new jobs wait behind a button. Jobs are removed {#30} days after they end.',
      },
      'jobs-detail': {
        label: 'Job details',
        tip: 'Why the job is where it is, the log of its current attempt, and what you can do with it.',
        body: 'The log shows only the current attempt; older ones open under Previous attempts. Reasons are short on purpose: the full error is on the Errors page. Export saves everything kept about the job as a file. Retry and Cancel show when your role allows them and the pipeline has them on.',
      },
      'jobs-actions': {
        label: 'Retry and Cancel',
        tip: 'The pipelines whose jobs can be retried and cancelled from the Jobs page. Only super admins change this.',
        body: 'Turn on one pipeline, check that its jobs retry and cancel as they should, then turn on the next. Everyone still needs the permission that the job’s own page asks for. Each change, retry and cancel is kept in the audit log.',
      },
      'jobs-state': {
        label: 'Job state',
        tip: 'Where the job is now: waiting for a worker, at work, ended, or held by something else.',
        body: 'Queued waits for a worker. Waiting is held by something else, such as a budget, another job or a choice. Will retry failed and tries again by itself. Failed used up its tries. DLQ is a message the queue gave up on; replay it from the Errors page.',
      },
      'jobs-live': {
        label: 'Live updates',
        tip: 'Live means changes show within seconds. Disconnected means the page refreshes more slowly, or not at all while you are offline.',
        body: 'While it is live, the page reads again only when a job changes. When the connection is lost it reads every few seconds at first, then about once a minute, and tries to connect again by itself. Reconnect does it at once. Retry and Cancel wait until the page could read again.',
      },
      'shorts-range': {
        label: 'Shorts jobs range',
        tip: 'The days the numbers and the list cover. Days are UTC days, today included.',
        body: 'Pick the last day, {#7}, {#30} or {#90} days, or set your own first and last day (up to {#92} days). Every number on the page and the list below use this range; this month’s allowances always show the current month.',
      },
      'shorts-runs': {
        label: 'Short suggestion runs',
        tip: 'How many times videos were read for Short ideas in the range, by a creator’s press or by themselves.',
        body: 'Every run started in the range: a creator pressed Suggest Shorts, or a new video was read by itself (when the automatic switch is on). The note splits them and says how many are still working.',
      },
      'shorts-success': {
        label: 'Success rate',
        tip: 'Of the jobs that finished in the range, the share that ended ready.',
        body: 'Ready jobs divided by ready plus failed ones. Jobs still working are left out, and cancelled ones are not counted as failures. A low rate means a look at the failures by reason.',
      },
      'shorts-time': {
        label: 'Time to ready',
        tip: 'From the request to ready: the middle value, and the average in the note.',
        body: 'Counted for jobs that ended ready in the range. The middle value (median) is the usual wait; the average is pulled up by long videos and by runs that waited for subtitles first.',
      },
      'shorts-ai-cost': {
        label: 'Short suggestions AI cost',
        tip: 'What the suggestion runs spent on AI in the range, from the same rows as Costs › AI spend.',
        body: 'The sum of the Short suggestions row of our AI usage record for these days: dollars, calls and Workers AI neurons. Costs › AI spend shows the same row for today and this month.',
      },
      'shorts-minutes': {
        label: 'Minutes read',
        tip: 'The length of the videos that ended with suggestions in the range.',
        body: 'Minutes of video read by runs that ended ready. The monthly hours each creator may use are under This month’s allowances, and their limits are set per tier.',
      },
      'shorts-suggestions': {
        label: 'Suggestions per run',
        tip: 'How many Short ideas a run left, on average, and how many in all.',
        body: 'Suggestions made by ready runs divided by those runs. Runs from before the count was kept are left out.',
      },
      'shorts-used': {
        label: 'Turned into Shorts',
        tip: 'The share of suggestions a creator made into a Short.',
        body: 'Suggestions of runs in the range that a creator exported as a Short, out of all the suggestions they made. It shows whether the ideas are useful.',
      },
      'shorts-reasons': {
        label: 'Failures by reason',
        tip: 'Why jobs failed in the range, the most common first.',
        body: 'Each reason with its count. Cancelled jobs are not failures and are not listed. A failure that needs someone also shows on the Errors page with a Retry.',
      },
      'shorts-exports': {
        label: 'Shorts exports',
        tip: 'Shorts cut from videos in the range: made, failed, still working and cancelled.',
        body: 'Every export started in the range. Made means the Short is ready. An export uses the creator’s monthly Shorts allowance only once it is made.',
      },
      'shorts-allowances': {
        label: 'This month’s allowances',
        tip: 'What each creator used this month against their tier’s Short limits, the most used first.',
        body: 'Suggestion hours (on a press and automatic) and Shorts made this month for the creators who used the most. The limits come from each creator’s tier; change them on the Tiers page.',
      },
      'shorts-list': {
        label: 'Shorts jobs list',
        tip: 'The jobs of one kind in the range, newest first, by state and channel.',
        body: 'Each row shows the job’s state, why it failed, its last log line and its cost or result. Open a job for its full details and log. Retry and Cancel are for admins who manage creators.',
      },
      'shorts-job': {
        label: 'Shorts job',
        tip: 'One suggestion run or export: what it read or cut, its state, reason, timings and cost.',
        body: 'Everything about one job. A retried suggestion run starts a new round that does not use the creator’s hours again. An export whose Short is ready to hand over waits for the creator to open Studio, which finishes it.',
      },
      'shorts-log': {
        label: 'Shorts job log',
        tip: 'What happened in the current attempt, newest first. Earlier attempts open in their own panel.',
        body: 'Each step of the current attempt with its time: queued, started, retried, failed with why, ready. Lines from earlier attempts are kept behind the Earlier attempts button.',
      },
      'shorts-status': {
        label: 'Shorts job status',
        tip: 'Amber waiting, blue working, green ready, red failed, grey cancelled.',
        body: 'A suggestion run waits for subtitles or for the sound, then reads the video; an export is cut, then processed. Failed jobs say why.',
      },
      'agent-usage': {
        label: 'Agent usage',
        tip: 'Which agent apps (AI assistants and the aun command line) people use with the platform.',
        body: 'One row per agent app people have signed in to, with its use. A red Blocked tag means it is on the block list.',
      },
      'agent-pulls': {
        label: 'Videos pulled from links',
        tip: 'Videos an assistant or the command line asked us to copy from a link, and how each copy went.',
        body: 'The copy runs in the background and is retried; after the last try the upload is marked failed and the person is told. Grey: waiting. Blue: copying. Green: copied. Red: failed. Only the link’s domain is kept.',
      },
      'agent-blocks': {
        label: 'Agent block list',
        tip: 'Agent apps and domains that may not use the platform. A block applies at once.',
        body: 'A blocked app cannot sign anyone in, refresh its sessions or call the API, within a minute. Blocking a domain blocks every app on it, subdomains included. The red tag says whether a block is one app or a whole domain. People keep their accounts and videos.',
      },
      'agent-status': {
        label: 'Agent tags',
        tip: 'Green: allowed or copied. Blue: copying. Grey: waiting or not allowed. Red: blocked or failed.',
        body: 'The tags on the agent cards share one rule: green is fine, blue is in progress, grey is waiting or simply not allowed, red is blocked or failed.',
      },
    },
    moderation: moderation.items,
    errors: errors.items,
    'review-alerts': reviewAlerts.items,
    comments: comments.items,
    community: community.items,
    contact: contact.items,
    approvals: approvals.items,
    audit: audit.items,
    'auth-requests': authRequests.items,
    'category-suggestions': categorySuggestions.items,
    content: contentHelp.items,
    videos: videosHelp.items,
    channels: channelsHelp.items,
    playlists: playlistsHelp.items,
    imports: importsHelp.items,
    deleted: deletedHelp.items,
    media: mediaHelp.items,
    'live-streaming': liveStreamingHelp.items,
    captions: captionsHelp.items,
    categories: categoriesHelp.items,
    translations: translationsHelp.items,
    users: usersHelp.items,
    invites: invitesHelp.items,
    tiers: tiersHelp.items,
    'tier-requests': tierRequestsHelp.items,
    emails: emailsHelp.items,
    'platform-settings': platformSettingsHelp.items,
    'site-theme': siteThemeHelp.items,
    'app-config': appConfigHelp.items,
    features: featuresHelp.items,
    payments: paymentsHelp.items,
    'age-rules': ageRulesHelp.items,
    'release-notes': releaseNotesHelp.items,
    notifications: notificationsHelp.items,
    'profile-emails': profileEmailsHelp.items,
    dashboard: dashboardHelp.items,
    'web-vitals': webVitalsHelp.items,
    'site-visits': siteVisitsHelp.items,
    discovery: discoveryHelp.items,
    ads: adsHelp.items,
    'mobile-apps': mobileAppsHelp.items,
    newsletter: newsletterHelp.items,
    social: socialHelp.items,
    status: statusHelp.items,
    sites: sitesHelp.items,
  },
};

export default help;
