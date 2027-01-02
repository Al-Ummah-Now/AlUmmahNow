# Trying ads on QA, from start to end

For after A8 part 2 is on QA. What should happen is in [docs/features/ads.md](../features/ads.md). About an hour, and a
second look the next day.

**Only QA.** Admin: `https://admin.qa.alummahnow.net`, website: `https://videos.qa.alummahnow.net`.

## What you need

- **Admin A**, who writes the ads. Role admin or super admin on QA (that gives `ads:read` and `ads:manage`), and may turn
  a switch on the Features page, decide reports in Moderation, and turn ads off for a channel.
- **Admin B**, who approves them. Another account with the same role. B never edits an ad or a sponsor during the run:
  whoever wrote a part of an ad can't approve it.
- Both can sign in again when the admin asks for a fresh sign-in, and each works in their own browser or profile.
- **Viewer 1**, an ordinary account: accepted the current terms, pays nothing, is on no paid tier and no trial, and isn't
  an admin. Its browser has no ad blocker. It can report a video. Some steps are done signed out.
- **Viewer 2**, an account that gets no ads: on a paid plan, or put on a paid tier by an admin.
- **Two pictures** of objects or places, no people, at least 640 × 360.
- **Two public videos**: one in a category that may have ads, over a few minutes long and not reported (step 4 says how to
  tell), and one Quran recitation.
- **An ordinary browser** for counting. Headless and automated browsers are not counted, on purpose.
- Invented sponsor: "Dalw Water Trust (test)" / «أمانة دلو للمياه (تجربة)», website `https://example.com`. That address is
  reserved for examples and answers, which the link check needs; `dalw.example` does not exist and is refused. Never a
  real organization's name.

Write down for each step: passed or not, the time in US Eastern, and a picture where something looks wrong.

## Steps

| # | Who | Do | Should happen |
|---|---|---|---|
| 1 | A | Ads › Sponsors: add "our own" (kind Our own, website: our QA website) and the invented one (kind Sponsor) | Both are in the list |
| 2 | A | New campaign for **our own** app's card: words in both languages, picture, a link to a page of the QA website, both places, Website, today to tomorrow. Save | It is saved with its picture. **New here:** first real picture upload, and the first link to our own site. If the link is refused, write down the exact message |
| 3 | A | Send for approval, then open the request | A can't approve it |
| 4 | B | Open the request: look at both cards and the whole picture, tick the four checks, approve | The campaign says it is showing or, with the switch off, that it would. Where ads show: Website is on. To test a video: `GET https://videos.api.qa.alummahnow.net/api/v1/videos/{id}` has `"adsAllowed": true` once the switch is on |
| 5 | A | Ads › Campaigns: Show ads on. Wait two minutes | If it waits for another admin, B approves it |
| 6 | Viewer | Open Home, scroll past the Shorts row; then the video. English and Arabic, phone and computer, light and dark | One card on each page, "Ad" / «إعلان» first, nothing moves when it comes. None beside the recitation, in Shorts, in search, or for viewer 2 |
| 7 | Viewer | About this ad | Who it is from, the days, what we don't use. Our own ad has no sentence about totals; the sponsor's ad (step 12) has it |
| 8 | Viewer | Hide this ad, reload. Then use a fresh profile | It stays hidden in that browser only |
| 9 | Viewer | Press the link | The page opens in a new tab at exactly the address the admin wrote, nothing added |
| 10 | Viewer | Report this ad, "Misleading or a scam". Once from the card, once signed out from `/en/report?type=ad&id={ad id}&surface=home` | "Report sent". The ad still shows |
| 11 | A | Moderation: open the reports | Type Ad, the reason in words, no name of whoever sent it. Decide one as "no action". Leave the other |
| 12 | A, B | Steps 2 to 4 again for the **invented sponsor**, link `https://example.com/` | Both ads now take turns. About says who paid, and that the sponsor only gets totals |
| 13 | Viewer | Counting: open Home **20 times** in the ordinary browser, each time with the card in view for two seconds. Press the link on **3** of them. Write down which ad each time | |
| 14 | A | Ads › campaign › Results, five minutes later | Today "so far". Shown and opened of the two ads add up to step 13 plus what steps 6 to 12 added. "Today's numbers can't be read" means the token lacks **Account Analytics: Read**: see the Errors page |
| 14a | Viewer, A | Page openings: keep reloading Home, leaving each page after two seconds, until Analytics › Web vitals (QA, 1 day) has a number for Home or the video page. One load in 20 is sampled, so it can take 50 or more. Write down how many samples LCP has for the two kinds of page | At least one sample. This is what the unusual day is compared with |
| 15 | A | Report for the sponsor, in English and Arabic: print, and the spreadsheet file | Under 10 openings reads "fewer than 10". The campaign's own name is nowhere in it |
| 16 | A | Edit the sponsor's ad (change a word), save | The approved version keeps showing until B approves the new one |
| 17 | A | Where ads show: turn ads off for the video's channel | The video has no card from its next opening. Allow it again: the card is back |
| 18 | Viewer, A | Report the test **video** itself, then dismiss the report | No card beside it while the report waits, and again after the decision |
| 19 | A | Moderation: the report left from step 11, outcome "stop the campaign" | The campaign stops within about two minutes, with the reason in its history |
| 20 | A | Stop the other campaign with a reason. Then Show ads off | No card anywhere, and no request to `/api/ads` from a page opened afterwards. The report address of step 10 now shows the ordinary report page, which doesn't know the type |

**The next day, after 2 am Eastern:** Results of both campaigns. Yesterday is no longer "so far", and its numbers are those
of step 14 plus what came after it.

**An unusual day, the same morning.** QA alone calls a day unusual from 5 times shown (`AD_UNUSUAL_QA` in
`apps/admin-api/wrangler.qa.jsonc`), so the day of this run is one. This is the only proof against the real Analytics Engine:

1. The Errors page has one item "An ad has very high counts" for each ad that was shown 5 times or more on the
   website, and no other item about ads. In Arabic it reads «إعلان أعداده عالية جدًا».
2. Its link opens the results. The notice names yesterday, the website, the number shown that day, and the openings of the
   website's pages: about 20 times the samples of step 14a. More if others used QA that day. The same notice is above the
   report. The report's sheet and its file do **not** mark that day: it was compared with the website's pages and not with
   other days of the ad. So there is no line about marked days under the buttons either.
3. The campaign's history has one row for it.
4. **No notice:** the page openings could not be read, or that day has no sample (step 14a). Look in admin-api's logs on QA for "How often pages were opened could
   not be read", and write down the message. **"About 0", although step 14a had samples:** they were read wrongly.
5. The morning after that: still one item and one row for that day.

## Not covered by this run

Two bad days of a link, five reports on one ad, a refused sponsor, a busy day with estimated numbers, and an unusual
day against the ad's usual one: these have automated tests. The apps have their own run.

## Afterwards

Show ads stays off on QA unless the week with the invented sponsor (A9) has started. After the next two mornings delete both
campaigns (a deleted one is not compared); their history and results are kept.
