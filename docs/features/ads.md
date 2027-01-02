# Our own ads

Quiet cards on Home and the video page, placed by our team in the videos admin. No ad network, no advertising SDK,
no advertising ID. Spec: wiki `epics/AUN-ADS-direct-ads-and-sponsorships.md`.

The feature is behind the `ads` switch ([feature switches](feature-switches.md)): **off everywhere by default**, and
admin-api refuses to turn it on in production until the Android and Apple apps with the card are out (owner,
2027-01-01: the website and the phone apps start together).

**Before the switch may be turned on in production**, all of these are done (the check is in
`admin-api/src/lib/feature-preconditions.ts`; the release that meets the last one removes it):

1. The Android and Apple apps with the card are out, with their stores' new answers.
2. The owner has approved the words of "Report this ad".
3. The Privacy Policy and the Terms that mention ads and reporting them are approved by the owner and live.
4. A day on QA with a known number of views gave the same numbers in the results.

This page is the contract for the website and the apps. The types, readers and labels are in
`packages/shared-types/src/ads.ts`; a client in another language copies the rules below. The **Status** column says
what is on `main`.

| Piece | Where | Status |
|---|---|---|
| Types, readers, the pick, dates | `shared-types/src/ads.ts` | here |
| Which videos may have an ad | `shared-types/src/ads-allowed.ts` | here |
| What an admin may enter, link rules | `shared-types/src/ads-input.ts` | here |
| Sponsors, campaigns, pictures, platforms, where ads are off | admin-api `/api/ads` | here |
| Approval, stop and start | admin-api `/api/ads`, `/api/workflows` | here |
| The admin's pages | admin-web `/ads` | here |
| `features.ads`, `GET /api/ads`, `adsAllowed` on videos | api-videos | here |
| Card on the website | web | here |
| Report type `ad` | admin-api, api-videos, admin-web, web | here |
| `POST /api/ads/count` | api-videos, web | here |
| Nightly totals, results, sponsor report, daily link check | admin-api, admin-web | here |

## What a client does

1. Read `GET /api/me/features`. Go on only when `features.ads` is `true`. Missing, unreadable or `false` means no ads.
   It is `false` for paying members (also while a canceled plan is still paid for, and for a plan or a paid tier an admin
   gave), so a client never sends the plan. Read it again after sign-in, sign-out and a purchase.
   **Signed in, but no valid token: no ads.** The server answers `false` to a token it doesn't accept. A client that has an
   account but no token to send (it expired and can't be renewed now) must not ask as if it were signed out: that answer
   is for people without an account. It shows no ads until it has a token again. On the website `GET /api/auth/token` says
   `signInEnded: true` when it has no token for an account that is still listed on the device.
2. On the video page, go on only when the video's `adsAllowed` is `true`. Missing means no.
3. Ask `GET /api/ads` after the page's own content. It fails, is slow or is empty: no card, and no message to the person.
4. Pick one ad on the device (below). One per page opening, and the same one until the page is left.
5. Show the card, count `shown` once, and `opened` once if the sponsor's link is pressed.

Never ask from any other screen: Shorts, search, channels, playlists, comments, live, prayer times, Qibla, the Quran
reader, settings, sign-in, support, Studio, notifications, widgets. Never offline, and never beside a downloaded video.

## `GET /api/ads`

Public, no account. `https://videos.api.alummahnow.net/api/v1/ads?surface=home&platform=ios&lang=en`

| Query | Values |
|---|---|
| `surface` | `home`, `watch` |
| `platform` | `web`, `android`, `ios` (iPhone and iPad), `macos`, `desktop` (Windows and Linux), `tv` |
| `lang` | `en`, `ar`: the language of the interface, not of the video |

A missing or unknown value is a 400. Send **no** `Authorization`, cookie, `channelId`, video id or other header or
query about the person or the page: the answer does not depend on them.

```json
{
  "success": true,
  "version": 1,
  "ads": [
    {
      "id": "adc_0f3c5a7e9b1d4f6082a4c6e8f0b2d4f6",
      "sponsor": { "name": "Dalw Water Trust", "kind": "sponsor" },
      "paidBy": null,
      "headline": "Clean water for 12 villages this winter",
      "body": "Dalw drills and repairs wells, and publishes what each one cost.",
      "image": { "url": "https://…/ads/….jpg", "alt": "A stone well under a wooden roof" },
      "link": { "url": "https://dalw.example/wells", "domain": "dalw.example" },
      "weight": 1,
      "startsAt": "2027-01-05T05:00:00.000Z",
      "endsAt": "2027-02-05T05:00:00.000Z"
    }
  ]
}
```

| Field | Notes |
|---|---|
| `id` | One language of one approved version of an ad. Hide, count and report use it. A changed ad has a new id |
| `sponsor.kind` | `sponsor`, or `own` for our own apps. Both carry the label "Ad" |
| `paidBy` | Who paid, only when that is not the sponsor. Shown in About this ad |
| `body`, `paidBy` | `null` when there is none |
| `image.url` | Complete and on our own domain: load it as it is. 16:9 |
| `link.domain` | What the link says: "Open dalw.example". Left to right in Arabic too |
| `weight` | 1, 2 or 3 |
| `endsAt` | The first moment it no longer shows |

- At most 10 ads. Texts are in `lang`: an ad without texts in that language is not in the answer.
- **Off is an empty list with 200**, never an error: the switch, the platform, or no live campaign.
- **A field you do not know in an ad: leave that ad out.** The server adds a field inside an ad only when clients that
  do not know it must not show that ad. Fields you do not know beside `ads` are ignored.
- Another `version`: no ads.

### Caching

`Cache-Control: public, max-age=30`. The server's own copy is kept 30 seconds too. The switch is
checked before that copy is read, so turning ads off doesn't wait for it; stopping a campaign reaches every new request
within about a minute. A page or screen that is already open keeps its card.

If the server can't read its ads it answers an empty list with `no-store`, so the next request asks again.

One address may ask 600 times a minute (`ADS_LIMITER`): loose, because a mosque or a mobile network shares one. Over that
is a 429 like any other failure: no card.

Keep the answer in memory only. Never show an ad from an answer older than 5 minutes: ask again, or show none. Look at the
answer's age, `startsAt` and `endsAt` in the moment the card is first drawn, not only when the answer arrives: a card may
wait a long time for its place to leave the view. Once drawn, it stays.

### The pick

From the ads that are not hidden on this device and where `startsAt <= now < endsAt`, one at random by weight
(`pickAd`): an ad with weight 3 comes three times as often as one with weight 1. None left: no card. Do not count
how often someone saw an ad and do not remember which one was shown.

## The switch, and the platforms

Three things must be true for a platform to get ads:

1. the `ads` switch on the Features page;
2. the platform is turned on in the admin's Ads page (all off at the start);
3. the campaign names the platform.

The client sees only the result: `features.ads` for the first, an empty list for the other two. `desktop` and `tv` are
valid and always empty until their stores have answered (spec §2, §15).

## `adsAllowed` on a video

A boolean on `GET /api/v1/videos/:id`. True only for a public video in a category that may have ads, that is not for children,
not age-restricted, not live, not a Short, not turned off by an admin (the video or its channel), and not reported and
waiting for a decision. A fact that is missing means `false`. Do not work it out on the device. It is not in lists, nor in
the editor's view (`?for=edit`): only the video page asks.

A new report, or an admin's "off", counts from the next opening of the video. Both are one read of the search database, only
while the switch is on and only for a video that may otherwise have an ad; no answer means no ads. The videos with a
report that waits for a decision are in `open_report_videos` (search migration 0202), a copy of what the reports
database says (`shared-types/src/open-reports.ts`): written when a report is filed or decided, and put right by
admin-api every 5 minutes. `open_report_sync` holds when that run was last complete. Before the first one, or 20 minutes
after the last, the copy is not believed and no video has ads beside it; api-videos looks every hour and reports
`cron:ads-open-reports` on the Errors page.

A video whose length and shape aren't known can't be told from a Short, so it has no ads. Older videos without this data
have none until the processing check has filled it in.

The categories are a list of what is allowed (`AD_CATEGORIES`), so a category an admin adds has no ads until it is
added to the code. Never: recitation of the Quran, tafsir, khutbahs, children's videos and news (`AD_NEVER_CATEGORIES`).
Ramadan and Hajj may have ads; a recorded prayer in them is turned off for that video in the admin.

## The card

- First the chip "Ad" («إعلان») and the sponsor's name, then headline, line and link. The picture has the `alt` text.
- Only the link opens the sponsor's page, in the system browser; on the website in a new tab with
  `rel="sponsored noopener noreferrer"`. Open `link.url` exactly as it came: nothing is added to it.
- A labelled region: "Ad from {sponsor}". It never takes focus by itself, and has no motion, sound or countdown.
- ⋮ menu: About this ad, Report this ad, Hide this ad.
- **About this ad** says who it is from, who paid (`paidBy`), why it is shown (everyone using this platform in this
  language sees it from `startsAt` to the day before `endsAt`, in US Eastern days), and what is not used: the account,
  your watch history, your searches, your location. For a sponsor's ad it adds that the sponsor only gets totals: how many
  times the ad was shown and opened. Our own ads leave that out.
- **Hide this ad** keeps the `id` on the device. It is never sent. Keep the newest 200. The focus goes to the page's
  content, and the page doesn't scroll.
- The sponsor's name may take two lines, three in narrow cards, and so may the link. **The end of the domain is always visible:** it says whose page
  the link opens. When a domain is too long for the two lines, cut its front ("…dalw-water-trust.example"), never its
  end. The website cuts from 31 letters on. Text follows the text size the person chose.
- Where the card has a kept height, count it in lines (name, headline, link), not in measured pixels: another system has another
  Arabic font. What doesn't fit in its lines ends in "…", and the sponsor's own line gets the whole lines that are left.
- The card never moves what the person is looking at. On the website's Home it comes only while its place is out of view
  (`useSteady`). On the video page its place is there, empty, from the moment the video's details arrive; if no ad comes, the
  space closes once it is out of view. If `features.ads` arrives later than the details, the card waits as on Home.
- On the website the styles inside the card do not have "ad" in their names: some filter lists hide names like
  `ad-label`, and a card must never stand without its label. A filter that hides the whole card is fine.

### The website inside one of our apps

No ads there: that app would contain ads its store answers don't name. **An app adds `?inapp=1` to every address of ours
that it opens in itself** (web view, Custom Tab, Safari view). The tab remembers it until it is closed
(`apps/web/src/lib/ads/inside-app.ts`). A page an Android app of ours opened is also known by the referrer
`android-app://<the app's package>`. An address that leaves for the person's own browser does not get the parameter.

The apps that are installed today need no update for this. Neither opens Home or a video in itself: their tabs are for
signing in and for quran.foundation, and every other link goes to the person's browser. On iPhone and Mac nothing else
would tell us (a Safari view says nothing about its app), so an Apple app that starts to open our pages in itself has to
add the parameter in that same version.

## Counting: `POST /api/ads/count`

`https://videos.api.alummahnow.net/api/v1/ads/count`, body as JSON with `Content-Type: text/plain` (the website: a
`fetch` with `keepalive`, because `sendBeacon` would send cookies) or `application/json`:

```json
{ "creative": "adc_0f3c5a7e9b1d4f6082a4c6e8f0b2d4f6", "surface": "home", "platform": "ios", "language": "en", "event": "shown" }
```

| `event` | When | How often |
|---|---|---|
| `shown` | At least half of the card was seen for one second without a break, in an active tab or app | Once per page opening |
| `opened` | The sponsor's link was pressed | Once per page opening |

- **Seen means nothing covers it.** A card behind a player that fills the screen, or under a dialog or a menu, is not shown;
  its second starts again when that is gone. The website looks at 18 places of the card when the second starts and when it
  ends (`hooks/useShown.ts`).
- **One page opening counts once**, also when the page asks for its ads again or gets another ad meanwhile. A reload and
  another video are other openings.

- Exactly these five fields. A message with any other field, also one a client adds later, is dropped whole, and the 204
  doesn't say so.
- A `User-Agent` is required, and must not look like a robot's or a script's (`isCrawlerUserAgent`, `isAutomatedAgent` in
  shared-types). OkHttp's own and `aun-apple` are fine.
- `web` counts only with the `Origin` of one of our sites (`CORS_ORIGINS`), which every browser sends by itself: another
  website can't make its visitors count. An app sends no `Origin`; with one, its message is dropped.
- No `Authorization` and no cookie. Nothing about the person, the device or the video.
- The answer is 204, counted or not. In production a command-line client gets 403 `forbidden_client` while Turnstile is
  enforced, as for every write. Send it once and forget it: no retry, no queue for later, nothing offline.
- Open the link at once; never wait for the message.

What the server does with it (`endpoints/ads/adsCount.ts` and `lib/ads/count.ts` in api-videos), in this order:

1. Drops robots and senders that don't say what they are, and everything while the `ads` switch is off.
2. Drops what is over 600 messages a minute from one address (`ADS_LIMITER`, with the plain address as its key, like our
   other limiters). When that limiter can't answer, the message goes on.
3. Reads the message, at most 256 bytes of it, and drops anything but the five fields, and a wrong `Origin`.
4. Drops a message about an ad that does not show there now: unknown, not approved, stopped, another language, place or
   platform. An ad that starts or ended within five minutes still counts: pages are open for a while.
5. Drops the same ad and event from one network (an IPv4 address or an IPv6 /64) over 20 a minute (`AD_COUNT_LIMITER`). Its
   key is a keyed hash that only the limiter holds, for that minute. When it can't answer, nothing is counted: too low is
   honest, too high isn't.
6. Writes one Analytics Engine point of the five values (binding `AD_EVENTS`; datasets `al_ummah_now_ads`, `…_stage`,
   `…_qa`; none locally), kept for three months. The address and the user agent are kept nowhere.

**The numbers are "about".**

- **Too high:** 20 a minute is still **28,800 a day** for each ad and event from one address, and more with more addresses.
  A script can also write any `Origin`. So the limits slow down someone who sends false counts; they don't stop them. The
  numbers are not made for billing.
- **Too low:** a mosque or a mobile network that shares one address is over the limit in a busy minute, and some browsers
  and ad blockers stop the message.
- **Roughly:** the limiters count for each Cloudflare location, not exactly.
- **A late press:** when a new version of an ad is approved, the old one is no longer counted after the copy of the list
  (30 seconds). Someone who still has the old card open and presses it then is not counted.

## Report this ad

Everyone, with or without an account, opens the website's report page, as for videos:

`https://videos.alummahnow.net/{en|ar}/report?type=ad&id={ad id}&surface={home|watch}&inapp=1`

(`inapp=1` only from our apps: the page then has no ads of its own.)

**While the `ads` switch is off there is no such report:** the page treats `type=ad` like a type it doesn't know, and
admin-api refuses to store one (404 `feature_off`). That also holds for an ad that was drawn before the switch went off:
the form then says that reports can't be sent right now. The page asks admin-api `GET /public/features/ads`
(`{ads: true | false | null}`), which waits for nothing else. When nobody can say, the page shows the form, and the
server decides when the report is sent (503 while it can't read the switch).

The language of the page is the language of the ad. The reasons, in this order (`AD_REPORT_REASONS`):

| Value | English | Arabic |
|---|---|---|
| `unsuitable` | Not modest, or not suitable for teenagers | غير محتشم أو لا يناسب المراهقين |
| `against_teachings` | Against Islamic teachings | مخالف لتعاليم الإسلام |
| `misleading` | Misleading or a scam | مضلِّل أو احتيالي |
| `bad_link` | The link is broken or unsafe | الرابط معطّل أو غير آمن |
| `other` | Something else (a note is needed) | سبب آخر |

In the moderation queue the report has the type `ad` and the ad's `id`.
The report is always sent without the account, also by someone who is signed in: nothing about the person is kept, and
the limits and the human check of guest reports apply (`POST /internal/guest-reports`).

What a report does (`apps/admin-api/src/lib/ads/reports.ts`, reports migration 0080):

- What was chosen and where the ad was are the first line of the report's text (`adReportText`, `readAdReport`); the
  admin shows them in words.
- **A report never stops an ad**, or anyone could take a sponsor down.
- **Kept or not:** the sender always gets the same answer. A report about an id that no ad has, or about a version that
  was never approved, is not kept. When the ads can't be read at that moment, it is.
- **Notices to the team** (Errors page, Needs action), only while the campaign shows or will show:
  - five open reports about the same version, in both languages together. Each network counts once for a version and a
    day; its later reports are kept, marked `again` in the first line, and don't count. Nothing else about the sender is
    kept: the counters are the keyed hashes of `guest_report_limits`, gone within two days.
  - "not modest" and "against Islamic teachings": at once, with the first report, one notice for a version and a day.

  A notice goes when the reports that raised it are decided.
- **Who decides** sees the card of the version that was reported, its link, language and place, and whether that version
  still shows. That needs no right to the Ads pages.
- Outcomes: no action, the campaign is stopped (`removed`), the sponsor is refused (`banned`). The last two need
  `ads:manage`; a moderator can only dismiss. A refusal stops every campaign of the sponsor that shows or will show, and
  none can be proposed until an admin accepts the sponsor again (Ads › Sponsors). Its stopped ads stay stopped.
- A stop is about the campaign, so about the version that shows now, also when an older one was reported. It closes the
  other open reports about what it stops, and a request that waits for approval, or the ad would start again although
  its report says that it was stopped. The note is the reason of the stop: 500 letters at most.
- **Who wrote or approved the reported version can't dismiss its reports**; they can stop it. A super admin can dismiss
  them, and the history says that it was their own ad (`ads.report-dismiss-own`).
- A report ends with its decision, and is deleted a year later like every report sent without an account.

## The admin's side

admin-api `/api/ads` (routes at the top of `apps/admin-api/src/routers/ads.router.ts`; what it answers is in
`shared-types/src/ads-admin.ts`). Tables: search migration 0199.

- **A campaign is a row with versions** (`ad_campaign_revisions`, `ad_creatives`), and a version is never changed: an
  edit writes a new one, with the sponsor's names as they are then. The approved version keeps showing until the new one
  is approved. Editing a sponsor changes no ad that is already written. The campaign's own name is only for us, so
  changing it alone makes no new version.
- **Two states are not stored:** "waiting for approval" is an open request, "ended" is the dates. While a request is
  open the campaign can't be edited or deleted: withdraw or refuse the request first.
- **Two people at once:** an edit of a campaign or a sponsor sends the `updatedAt` it was made from, and is refused with
  `version_conflict` when that is no longer the newest. Following a link takes seconds, so what was checked before it
  (the sponsor, an open request, a deletion) is checked again by the write itself.
- **A lost answer:** the form makes the campaign's id (`adk_` and 32 hex digits) and sends it with `POST /campaigns`. The
  same id again from the same admin, while the campaign is still at its first version, answers what is stored with
  `repeated: true`, and the form then saves over it. Any other use of a taken id is `version_conflict`. An edit that is
  sent again and is already what is stored is answered as done.
- **Nothing typed is lost:** the form keeps its words in the browser tab (`admin-web/src/lib/ads/draft.ts`) until they are
  stored: a link, Back, a fresh sign-in or someone else's edit leaves them there, with Start over beside them.
- **Pictures:** the form crops to 16:9 and writes a JPEG of 1280 × 720; api-videos takes nothing else, decodes it
  and writes it again (the Images binding, one transformation for each upload), cuts out all metadata, and stores it on
  our image host under `/ads/` by its hash. A campaign takes only a picture this environment stored. It is never looked
  up at the sponsor. `invalid_image` and `image_size` are the picture's fault; anything else that fails, or takes longer
  than 15 seconds, is `image_service_unavailable`. The form refuses a picture whose 16:9 part is under 640 × 360, and
  zooms no further than that.
- **Editing and deleting** a campaign need the `updatedAt` the page was opened with (`PUT` in the body,
  `DELETE /api/ads/campaigns/:id?updatedAt=…`). When someone else changed it since: 409 `version_conflict`.
- **Links** are checked by their address, then followed by api-videos: public https addresses only, three redirects at
  most, and the last page must be the sponsor's. A site that turns our checker away (401, 403, 429) is accepted with
  `link.seen: false`, and the admin opens the link by hand. `dns_failed` (the name could not be looked up) says nothing
  about the page.
- **Once a day while it shows** (`lib/ads/link-watch.ts`, the hourly run at 06:00 UTC) each approved link is followed again.
  Two bad days in a row (two checks at most 48 hours apart) stop the campaign; a link that now leads to another site stops it at once. The reason is
  `link_failed`, by `system`, in the campaign's history; a waiting request is closed and the Errors page gets one item.
  A name that could not be looked up, and a check of ours that failed, are not bad days. One good day starts the count again.
  While the `ads` switch is off, or can't be read, no link is followed and nothing is stopped.
- **Pictures nobody used** are deleted by api-videos' daily run (`lib/ads/pictures.ts`): those no version of any campaign
  names and that are older than 7 days, 200 a night at most. A version is never deleted, so neither is its picture.
- **Off for a video or a channel** (`ad_exclusions`), with a reason.
- Every change is in the audit log (`content:ad-…`, area "Ads") with the values before and after. Only people with
  `ads:read` see those entries, on the content log too.

## Results

- **Nightly** (`apps/admin-api/src/lib/ads/totals.ts`, 06:00 UTC, which is after midnight US Eastern) the last three finished days are
  read from Analytics Engine and written anew into `ad_daily_totals`: one row for each creative, place, platform and
  language. Running twice changes nothing. Nothing is asked when no version of any campaign could be seen in those days:
  after `ads` is turned off, the last three days are still added up, and then nothing.
- **Missed nights:** a day that is added up gets a row without an ad (`creative_id` is empty) in the same batch as its counts
  (`lib/ads/days.ts`). A day without that row on which an ad could be seen is caught up with: 10 a night, the oldest first, up to 88
  days back, as Analytics Engine keeps three months. One day that can't be read doesn't keep the others out; only a refused
  token or throttling ends the night, or ten days that failed. An answer without rows of its own (`success: false`, or no `data`) is a failure
  and never "no counts". Until then, and for good when it is too late, the results and the report name the day. What could be seen comes from the switch's history and the dates of each version.
- **A stored number doesn't get worse:** for each ad, exact beats estimated, an exact number never goes down, and an estimated one
  doesn't drop by more than a fifth. A drop of more than a fifth is always logged. An ad missing from an answer keeps its rows.
- **The token** needs **Account Analytics: Read**. When it can't be read, or Cloudflare refuses it, the Errors page gets one item. A night that
  read everything or had nothing to do closes it, and so does a live read when no day is missing.
- `GET /api/ads/campaigns/:id/results` answers over all versions, with today (and yesterday until its night has run) read
  live and marked `soFar`. `today` is `unavailable` when that read failed, and `not_set_up` only where nothing is counted
  (a local copy). `missing` lists the finished days that are in none of the numbers. With no numbers at all, the page and the
  report say so and show no zero.
- **Estimated:** on a busy day Analytics Engine keeps a sample (`_sample_interval` above 1). The day is marked, and stays so.
- **A TV** can't tell who opened an ad: `opened` is null there, shown as "not measured" and left out of the share.
- **The sponsor's report** (`/ads/:id/report`, `apps/admin-web/src/lib/ads/results.ts`): one sheet in English or Arabic to print or save as
  PDF, or a CSV. It names the ad by its headline and never by the campaign's own name, and has neither the reason of a stop nor
  anything about a report but their number. Fewer than 10 openings are written as "fewer than 10". The admin sends
  it; nothing is sent from here. Shown and opened say "about" there (§Counting), with one sentence on how we count; a file keeps
  plain numbers and says it in the column's name. Missing days are named in both, and unusual days are marked (below). The results page shows the admin what was counted, also below 10.

### Unusual days

The limits on counting slow someone who sends false counts and don't stop them (§Counting), and nobody can be named, because
nothing about a sender is kept. So each night, after the totals, the last 14 finished days and any older ones caught up with (in that night only) are looked at
(`apps/admin-api/src/lib/ads/unusual.ts`), for each campaign and platform. A day is unusual when:

| `why` | Rule | From |
|---|---|---|
| `usual` | More than 3 times the ad's usual day: the middle one of the up to 14 days before it, when there are at least 3. When more pages were opened than on those days, as much more is allowed, at most 3 times: so over 9 times the usual day is always told | 300 shown, 30 opened |
| `early` | With only one or two days before it: more than 10 times the higher one, or 10 times the number in the next column when that is more | 300 shown, 30 opened |
| `pages` | On the website, shown more than 10 times as often as Home and video pages were loaded. Also finds an ad that gets false counts from its first day | 300 shown |
| `limit` | Fewer than three days before it, and no page samples to compare with (always so in an app, and for openings): a fixed limit | over 10,000 shown (30,000 on the website when page samples explain it), over 1,000 opened |
| `pressed` | Opened more than half as often as it was shown. Never on a TV | 30 opened |

- **What is usual:** days found by `pages`, `pressed` or `limit` are left out of it, or false counts from the first day would become the
  usual day. A steady high ad still gets one: with fewer than three other days, seven `limit` days in the two weeks before count as
  its usual ones. A shorter burst teaches nothing. False counts on seven days do, after the admins were told.
- **Days still to be caught up with:** while earlier days of the ad are not added up yet, a day is not judged by `early` or `limit`. It is
  looked at again each night, and after ten nights it is judged by what there is.
- **The numbers** are all in `AD_UNUSUAL_RULES`. On QA alone `AD_UNUSUAL_QA` in `wrangler.qa.jsonc` lowers two of them, for the QA run.
- **Page openings** come from the page speed samples (`docs/operations/rum.md`): 1 load in 20, by the kind of page. Few
  samples say little, so each rule leaves room for chance. A video opened from another one loads no page and has no
  sample, which is why `pages` needs 10 times. Anyone can send a false sample, as with a false count: that can hide a new ad's first
  days from `pages`, but not a day over 30,000 shown, nor a later one over 9 times the usual day. When the samples can't be read, or a day has none,
  that says nothing about the day: `pages` is left out, and no growth is allowed for.
- **What the admins get:** one item on the Errors page ("An ad has very high counts"), the days with their numbers on the
  campaign's results and above its report, and a row in its history. The numbers stay as they were counted.
- **What the sponsor gets:** the sheet and the file mark a day "much higher than usual", with the note that some of these may not
  be real views, only when it was compared with other days of the ad (`usual`, `early`). `limit`, `pages` and `pressed` are for the admins
  alone: a popular ad would carry the mark for no reason. Under the report's buttons the admin reads how many days are marked.
- **Once:** the history row's id is the campaign, day, platform and event. A night that runs twice, two at once, or the next
  nights looking at the same day add nothing. The alert goes out before the rows are written, so a night that stops in between tells it
  again, to the same item. A rise that goes on adds its days to the history and isn't told again while one of the three days
  before was found too.
- It doesn't prove anything: a video that many people share can do the same. And it doesn't see someone who stays below these
  numbers: in an app's first days that is up to 10,000 shown a day.

## Approval

`ads.campaign.approve` in the [approval workflows](../../apps/admin-api/src/lib/workflows/ad-actions.ts). Permissions
`ads:read` and `ads:manage` (admins and super admins).

- `POST /api/ads/campaigns/:id/propose` asks for the newest version, after the link is checked once more. The request
  is decided under `/api/workflows/requests/:id`, like every other one, and expires after 7 days.
- **At least one other admin**, whatever the rules page says, and always someone with `ads:manage`, whoever the rule
  names. Who proposed it can't approve it. Nor can who made the campaign, or anyone who wrote a version since the
  approved one: a small edit by someone else doesn't hand them their own ad to approve. They can withdraw the request.
- **Nobody left to approve** (every admin wrote a part of it, or the rule names only people without `ads:manage`):
  asking is refused with 409 `nobody_can_approve`, so the campaign stays open for editing. What to do: another admin
  approves it; or one admin makes a new campaign alone, and the other approves that one. With two admins, whoever
  didn't make the ad shouldn't edit it, but tell its maker what to change.
- **Four checks** (`AD_APPROVAL_CHECKS`) are confirmed one by one: an approval sends their keys in `checks`, and one
  without all of them is refused (`checks_missing`). The request names them with their texts in `approvalChecks`, so a
  client shows what it is given.
- **The approver sees the ad itself:** the card in each language, the whole 16:9 picture (beside the one people see now,
  when it changed), and the sponsor's website and kind. The request's field `version` says which version it asks about;
  while the page can't read that very version, it says so and Approve stays off.
- **What was asked for must still be so.** A newer version, a stop, a deletion, a refused sponsor or a last day that has
  passed makes the request stale, and approving it starts nothing. Asking is refused for the same reasons, also when
  it happened in the seconds the link was being followed.
- **Stop** (`POST /api/ads/campaigns/:id/stop`, with a reason) needs no approval and is immediate. It also closes a
  request that waits for a newer version. Starting again is a new request.
- Each step is in the campaign's own history as well as in the request's.
