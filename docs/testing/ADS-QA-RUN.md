# Trying ads on QA

About 20 minutes, one admin. What should happen is in [docs/features/ads.md](../features/ads.md). **Only QA.** Admin:
`https://admin.qa.alummahnow.net`, website: `https://videos.qa.alummahnow.net`.

You need: an admin account; a picture and an MP4 of up to 15 seconds, of objects or places, no people; an ordinary browser without an ad
blocker, signed out; a public video in a category that may have ads, longer than three minutes; a Quran recitation. The
advertiser is invented: use `https://example.com/`, an address reserved for examples. Never a real organization.

| # | Do | Should happen |
|---|---|---|
| 1 | Ads: turn Show ads on | If it waits for another admin, that admin approves it (the Features rule, not one about ads) |
| 2 | New ad: the picture, link `http://example.com`, Save | One sentence under the link. The picture is still there |
| 3 | Link `https://example.com/`, both positions, no days, Normal, Save | It is in the list, on, named example.com |
| 4 | After a minute, in the signed-out browser: Home past the Shorts row, then the video. English and Arabic, phone and computer, light and dark | One card: "Ad" / «إعلان», example.com, the picture. Nothing moves when it comes. None beside the recitation |
| 5 | Press the card. Then ⋮: About, Hide (and reload) | example.com opens in a new tab. About says only the name of who it is from. Hidden, it stays hidden in that browser |
| 6 | New ad: the video, link `https://example.org/`, Video page, High, Save | After a minute only this one shows on the video page, plays once without sound, and not with reduced motion. Home still has the first |
| 7 | Turn the second one off with its switch | After a minute the first is back on the video page |
| 8 | On the video's admin page: No ads on this video | No card from its next opening. Turn it back |
| 9 | Open Home 10 times with the card in view for two seconds, press it twice. Wait five minutes | Shown and Opened in the list grew by 10 and 2 |
| 10 | Report the ad from its card. In Moderation › Reports: turn the ad off | The report shows the card and the link. The ad is off in the list, and gone after a minute |
| 11 | Delete both ads, turn Show ads off | The audit log has each step. No card, and no request to `/api/ads` from a page opened afterwards |

Write down what didn't happen, with the time in US Eastern and a picture.
