# Ads

Quiet cards on Home and the video page, placed by our team in the videos admin. No ad network, no advertising SDK,
no advertising ID. Spec: wiki `epics/AUN-ADS-direct-ads-and-sponsorships.md`.

An ad is five things: its **media** (a picture or a short video), a **link**, a **position** (Home, the video page or both),
a **schedule** (a first and a last day, each optional) and a **priority**. Saving it turns it on.

The feature is behind the `ads` switch ([feature switches](feature-switches.md)): **off everywhere by default**, and
admin-api refuses to turn it on in production until the Android and Apple apps with the card are out (owner,
2027-01-01: the website and the phone apps start together).

**Before the switch may be turned on in production**, all of these are done (the check is in
`admin-api/src/lib/feature-preconditions.ts`; the release that meets the last one removes it):

1. The Android and Apple apps with the card are out, with their stores' new answers.
2. The owner has approved the words of "Report this ad".
3. The Privacy Policy and the Terms that mention ads and reporting them are approved by the owner and live.
4. [The run on QA](../testing/ADS-QA-RUN.md) passed, and a known number of views gave the same numbers in the list.

This page is the contract for the website and the apps. The types, readers and labels are in
`packages/shared-types/src/ads.ts`; a client in another language copies the rules below.

| Piece | Where |
|---|---|
| Types, readers, the pick, dates | `shared-types/src/ads.ts` |
| Which videos may have an ad | `shared-types/src/ads-allowed.ts` |
| What an admin may enter, link rules, sizes | `shared-types/src/ads-input.ts` |
| Saving, the counts, the daily look at links | admin-api `routers/ads.router.ts`, `lib/ads/` |
| The Ads page, and "No ads" on a video's and a channel's page | admin-web `components/ads/` |
| `features.ads`, `GET /api/ads`, `adsAllowed`, counting, media | api-videos `endpoints/ads/`, `lib/ads/` |
| The card | web `components/ads/`, `hooks/useAd.ts` |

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
5. Show the card, count `shown` once, and `opened` once if its link is pressed.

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
      "sponsor": { "name": "dalw.example", "kind": "sponsor" },
      "paidBy": null,
      "headline": "dalw.example",
      "body": null,
      "image": { "url": "https://…/ads/….jpg", "alt": "dalw.example" },
      "video": "https://…/ads/….mp4",
      "link": { "url": "https://dalw.example/wells", "domain": "dalw.example" },
      "weight": 2,
      "startsAt": "2027-01-05T05:00:00.000Z",
      "endsAt": "2027-02-05T05:00:00.000Z"
    }
  ]
}
```

| Field | Notes |
|---|---|
| `id` | Hide, count and report use it. An ad keeps it when it is edited |
| `sponsor.name` | The one name on the card: the link's domain, or the app's name when the link is an app's page in a store |
| `headline`, `image.alt` | The same name. **Leave the headline out when it equals the name**, or it stands there twice |
| `sponsor.kind`, `paidBy`, `body` | Always `sponsor`, `null` and `null`: released apps read them |
| `image.url` | Complete and on our own domain: load it as it is. 16:9. For a video, its still |
| `video` | Only on `platform=web`, and only when the ad is a video |
| `link.domain` | The domain the link opens. Left to right in Arabic too |
| `weight` | The priority: 3 high, 2 normal, 1 low |
| `endsAt` | The first moment it no longer shows. An ad without a last day has one in 2100 |

- At most 10 ads. Both languages get the same ones.
- **Off is an empty list with 200**, never an error: the switch, a platform that isn't open yet, or no ad that is on.
- **A field you do not know in an ad: leave that ad out.** The server adds a field inside an ad only when clients that
  do not know it must not show that ad. Fields you do not know beside `ads` are ignored.
- Another `version`: no ads.

### Caching

`Cache-Control: public, max-age=30`. The server's own copy is kept 30 seconds too. The switch is
checked before that copy is read, so turning ads off doesn't wait for it; turning one ad off reaches every new request
within about a minute. A page or screen that is already open keeps its card.

If the server can't read its ads it answers an empty list with `no-store`, so the next request asks again.

One address may ask 600 times a minute (`ADS_LIMITER`): loose, because a mosque or a mobile network shares one. Over that
is a 429 like any other failure: no card.

Keep the answer in memory only. Never show an ad from an answer older than 5 minutes: ask again, or show none. Look at the
answer's age, `startsAt` and `endsAt` in the moment the card is first drawn, not only when the answer arrives: a card may
wait a long time for its place to leave the view. Once drawn, it stays.

### The pick

From the ads that are not hidden on this device and where `startsAt <= now < endsAt`, those with the **highest `weight`**;
of these, one at random (`pickAd`). So a lower priority shows only where no higher one can be shown: none is on for that place,
or the person hid them. None left: no card. Do not count how often someone saw an ad and do not remember which one was shown.

### Platforms

`web`, `android`, `ios` and `macos` are open (`AD_PLATFORMS_OPEN`). `desktop` and `tv` are valid and always empty until their
stores have answered (spec §2, §15). There is no switch for one platform.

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

- First the chip "Ad" («إعلان») and the name, then the media. Nothing else.
- The whole card is one link, named by the name. It opens in the system browser; on the website in a new tab with
  `rel="sponsored noopener noreferrer"`. Open `link.url` exactly as it came: nothing is added to it.
- A labelled region: "Ad from {name}". It never takes focus by itself, and has no sound or countdown.
- **A video** has no sound and plays once, while at least half of it is visible. With reduced motion or a data saver the still stays.
- ⋮ menu: About this ad, Report this ad, Hide this ad.
- **About this ad** says who it is from (the name, nothing more), that everyone sees the same ads, and what is not used: the
  account, your watch history, your searches, your location. Only totals are counted. The words are in `apps/web/src/lib/ads/text.ts`.
- **Hide this ad** keeps the `id` on the device. It is never sent. Keep the newest 200. The focus goes to the page's
  content, and the page doesn't scroll.
- The name may take two lines. **The end of a domain is always visible:** it says whose page the link opens. When it is too
  long, cut its front ("…dalw-water-trust.example"), never its end. Text follows the text size the person chose.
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
| `opened` | The link was pressed | Once per page opening |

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
4. Drops a message about an ad that does not show there now: unknown, turned off, another place or platform. An ad that
   starts or ended within five minutes still counts: pages are open for a while.
5. Drops the same ad and event from one network (an IPv4 address or an IPv6 /64) over 20 a minute (`AD_COUNT_LIMITER`). Its
   key is a keyed hash that only the limiter holds, for that minute. When it can't answer, nothing is counted: too low is
   honest, too high isn't.
6. Writes one Analytics Engine point of the five values (binding `AD_EVENTS`; datasets `al_ummah_now_ads`, `…_stage`,
   `…_qa`; none locally), kept for three months. The address and the user agent are kept nowhere.

**The numbers are "about".**

- **Too high:** 20 a minute is still **28,800 a day** for each ad and event from one address, and more with more addresses.
  A script can also write any `Origin`. So the limits slow down someone who sends false counts; they don't stop them.
- **Too low:** a mosque or a mobile network that shares one address is over the limit in a busy minute, and some browsers
  and ad blockers stop the message.
- **Roughly:** the limiters count for each Cloudflare location, not exactly.

**What the list in the admin shows** (`apps/admin-api/src/lib/ads/totals.ts`): since the ad was made, the finished days from
`ad_daily_totals` and today read live. Each night the last seven finished days (US Eastern) are added up. A day there only ever grows, so a
missed night or one that ran twice changes nothing. The token needs **Account Analytics: Read**; when it can't be read, the
Errors page gets one item and the list shows what is stored.

## Report this ad

Everyone, with or without an account, opens the website's report page, as for videos:

`https://videos.alummahnow.net/{en|ar}/report?type=ad&id={ad id}&surface={home|watch}&inapp=1`

(`inapp=1` only from our apps: the page then has no ads of its own.)

**While the `ads` switch is off there is no such report:** the page treats `type=ad` like a type it doesn't know, and
admin-api refuses to store one (404 `feature_off`). That also holds for an ad that was drawn before the switch went off:
the form then says that reports can't be sent right now. The page asks admin-api `GET /public/features/ads`
(`{ads: true | false | null}`), which waits for nothing else. When nobody can say, the page shows the form, and the
server decides when the report is sent (503 while it can't read the switch).

The language of the page is the language of the app. The reasons, in this order (`AD_REPORT_REASONS`):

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

- What was chosen and where the ad was are the first line of the report's text (`adReportText`, `readAdReport`); the
  admin shows them in words.
- It is an ordinary report in the moderation queue. **A report never turns an ad off by itself**, or anyone could take an ad down.
- The sender always gets the same answer. A report about an id that no ad has is not kept. When the ads can't be read at
  that moment, it is.
- Who decides sees the card, its link, the place, and whether the ad is on. That needs no right to the Ads page.
- Outcomes: no action, or the ad is turned off (`removed`), which needs `ads:manage`, closes the other open reports about it, and
  can be undone on the Ads page.
- A report ends with its decision, and is deleted a year later like every report sent without an account.

## The admin's side

One page, **Ads**: the "Show ads" switch, the list, and a form in a dialog. Only people with `ads:manage` (admins and super
admins). admin-api `/api/ads` (routes at the top of `apps/admin-api/src/routers/ads.router.ts`); table `ads`, search migration 0207.

- **Save = it is on**, also for an edit of one that was off. No second person is asked.
- **The name** on the card is made by the server from the link.
- **A lost answer:** the form makes the ad's id (`adc_` and 32 hex digits), so a save pressed again is the same ad.
- **Two people at once:** a save, and turning an ad on, count only for the ad as it was when they began. If somebody saved it, turned it
  off or deleted it in those seconds, nothing is written (409 `version_conflict`). Turning off always works.
- **Refused:** one sentence at the field it is about, and nothing typed is lost. The answer is 400 `invalid_request` with `fields`,
  or a code about the file.
- **No ads here:** a switch on a video's and on a channel's own admin page (`ad_exclusions`).
- Every change is in the audit log (`content:ad-item:<id>`, `content:ad-exclusion:<type>:<id>`, area "Ads") with the values before
  and after. Only people with `ads:read` see those entries, on the content log too.

### Media

- **A picture** is cut to its 16:9 middle in the browser and sent as a JPEG of 1280 × 720. One whose 16:9 part is under 640 × 360 is refused.
- **A video** is an MP4 (H.264) of at most 15 seconds and 5 MB. The browser makes its still, and both are sent.
- api-videos (`lib/ads/media.ts`, `mp4.ts`) decodes the picture and writes it anew (the Images binding, one transformation for each
  upload), cuts all metadata out of both files, and stores them on our image host under `/ads/` by their hash. Showing an ad never
  contacts the advertiser. A service that fails or takes over 15 seconds is `media_service_unavailable`: nothing is known to be
  wrong with the file.
- Files no ad names any more are deleted by the daily run once they are 7 days old, 200 a night at most (`lib/ads/files.ts`).

### Links

- Any public https page. Refused by the address alone: a login or a port in it, a number instead of a name, link shorteners, downloads.
- **In an app store only the page of one app**, in exactly the store's own form, in Google Play, the App Store or the Microsoft
  Store: no search, developer page, list or lookalike name, and no parameters but the language and country.
- On save, and when an ad is turned on, api-videos follows the link (`lib/ads/link-check.ts`): public https addresses only, three
  redirects at most, and it must end on the same site; a store link on the same app's page. A site that turns our checker away (401, 403, 429) passes.
- **Once a day while it shows** (`lib/ads/link-watch.ts`, 06:00 UTC) the link is followed again. Two bad days in a row turn the ad
  off, and the Errors page gets one item. A name that could not be looked up, and a failure of ours, are not bad days. While
  the `ads` switch is off, or can't be read, nothing is followed and nothing turned off.
