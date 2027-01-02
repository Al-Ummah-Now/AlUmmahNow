# Women blurred in videos

A video plays as it was uploaded until it is checked. Where the check finds women they are blurred for every viewer, and a
switch on the video shows them for that video only. Nothing is ever blurred as a whole (owner, 2027-01-01).
Spec: wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`. The feature is behind the `blurWomen` switch
([feature switches](feature-switches.md)): **off everywhere**, and the admin API refuses to turn it on
while no blurred versions are made.

## What exists now

| Piece | Where |
|---|---|
| The record of a video's check and the rule for which version plays | `packages/shared-types/src/blur-women.ts` |
| The switch and the refusal to turn it on | `feature-registry.ts`, `apps/admin-api/src/lib/feature-preconditions.ts` |
| What the API gives out: one decision, `choosePlayback` | `apps/api-videos/src/lib/media/playback.ts`, `src/lib/blur-women.ts` |
| No clear address in any answer | `apps/api-videos/src/middleware/blur-guard.ts`, `src/lib/media/blur-guard.ts` |
| The clear version, after the viewer used the switch on the video | `POST /api/videos/:id/clear-playback` (`endpoints/video/videoPlayback.ts`) |
| The queue of checks | `apps/api-videos/src/lib/media/video-blur-queue.ts`, `apps/blur-check/src/videos.ts`, `apps/blur-check/container/video.py` |
| The making of the blurred version | `apps/api-videos/src/lib/media/video-blur-make.ts`, `apps/media/src/women-run.ts`, `apps/media/container/women.mjs` |

The check of videos runs on QA only, while the switch is on there. While the switch is off every answer is the same
as before.

## The record

`womenBlur` on the stored video, next to `r2`:

- `of`: the clear rendition that was checked. A new encode of the same file keeps the answer and the blurred version.
- `source`: the content it is about, as in [Corrections](#corrections). Missing: the first file, without a Studio edit.
- `result`: `women` or `none`; missing while the check has not ended, or failed.
- `blurred`: the version with the women blurred. It stays when a person decides that there are none, for the way back.
- `decided`: which decision of a person the answer knows of.

**A change of visibility** that moves `r2` to the other folder has to move `blurred` too, in the same write. Until that exists a
video made private stops playing while the switch is on, and its public blurred files stay reachable at their old address: a
condition of the lock. **Another file** has to take the whole record away with it.

## While the switch is on

- Of a video that has a blurred version, `GET /api/videos/:id`, playlists, the play queue, the player's fallback, other
  sites' player and the admin's player get only that one, in `playUrl` and `sources`, so apps already installed are right too.
- `blur: { state: 'women' }` tells the player to show the switch. Missing: nothing is blurred.
- Only `POST /api/videos/:id/clear-playback` names the clear version. An app calls it when the viewer uses the
  switch, never ahead of time, and does not keep the answer: a replay starts blurred.
- Bunny holds no blurred version, so it is not offered for such a video.
- The clear MP4 (downloads, X, other sites' preview) and the separate sound tracks in the clear folder are not
  given out for it either, until blurred twins exist.
- People who may edit the video still get its clear files in the editor (`?for=edit`).

A new answer that names a media file must go through `choosePlayback`, or ask `clearIsHidden` first.

**Where the clear files lie** (`desiredAccess`). Once a video has a blurred version, all its clear encodes are in the private
folder, `priv/<id>/<rev>/`, and every address to them is signed and ends. This goes by the record, not by the switch, so the
files are private before the switch is turned on; the video plays as before. What follows from it:

- A video that was not checked, or has no women, lies where it always did.
- The public encodes, older ones too, are moved or removed when the blurred version is recorded, without the usual wait.
- A download is a signed address for `video.mp4` alone. There is no public MP4 then: search engines and the
  video sitemap get none.

**Still open, and why the switch is locked:** the conditions are in the spec, §12.

## Which version plays (`blurPlay`)

| The record says | Plays | Switch on the video |
|---|---|---|
| Nothing: it waits for its check, for money too | The video as it is | No |
| The check failed | The video as it is | No |
| No woman found | The video as it is | No |
| A woman found, no blurred version yet | The video as it is | No |
| A woman found, and the blurred version is there | The blurred version, also after a new encode | Yes |
| The same, but that version can't be given out (damaged, or its files are in the wrong folder) | Nothing | No |

So a blurred version, once it exists, is the only thing that changes a video, and from then on its clear version never plays by itself.

**When the switch can't be read** (the database is away), a server goes by what it read last. One that has read
nothing yet asks `ops/blur-women.json` in `global_settings`, where each server that reads a changed answer leaves
it. If that can't be read either: off while the switch is locked (`BLUR_WOMEN_LOCKED`), blurred once it is not.

Each version is a complete set of files in its own folder with a random name. A blurred playlist never
points into the clear files: their address would be readable in it before the viewer used the switch.

## The spending limit

$30 a month for the whole feature, tests and measuring included (owner, 2027-01-01). `apps/media/src/blur-budget.ts`
keeps the amount, and every job of the feature asks it before it starts a container.

- Each environment has a fixed part (`BLUR_BUDGET_CENTS`): production $23, QA $6, stage $1. A test holds their sum
  at $30. Brands share their environment's part.
- A job reserves the most it can cost, by the longest time its container may run, and is stopped at that time.
  Every try reserves again. What it really used takes the place of the reservation.
- Each kind of job stops at its part of the month's total, whoever spent it (`CEILING`): checks of videos at 80%, uploaded
  pictures at 90%, and later tries of blurred versions (`women`) at 100%. What can't be paid for any more is shown as it is.
- **A check reserves the making of its blurred version as well**, as the one is worth nothing without the other. When women are found that part is kept under
  the video's name (`holdBlur`), and the making takes its place. When none are found it is free again. Kept and never used, it counts as spent after a day.
- **One video may use a tenth of the month's limit for its check** (`ONE_VIDEO`): $2.30 in production, $0.60 on QA.
- Anything unreadable or lost counts as spent, and then nothing starts.
- `GET /internal/blur-budget` on the media Worker tells the month's use. Storage and requests are not in it.

## The files of the blurred version

`lib/media/r2-delivery.ts` looks after them as it does after an encode.

- They lie in the folder that fits the video: the public one of a public video, else the private one. The clear version beside a blurred one is
  always private, also of a public video; its addresses are signed and end.
- After a new encode of the same file the blurred version goes on playing. With **another file** (a Studio edit, a replaced file, one sent again after it was
  refused, or one whose length differs by more than a second) the answer and the version leave the record in the moment the new file plays, which
  plays as it is until it is checked.
- A version that the record does not name any more is deleted after its time, like a replaced encode, as somebody may be watching it.
- Separate sound tracks are copied into it, and its own master (`master_a1.m3u8`) names them. When one of them may not be heard any more, `master.m3u8`
  plays, with the video's own sound. Only the tracks that it has are offered.

## The queue of checks

Every public video with a finished encode waits until its row in `video_blur` says otherwise (`nextVideo`), so nobody has to fill the queue. First what the team waits for (`rank`, set when somebody opens or decides about a video that was not checked, `checkFirst`), then
videos of the last seven days, the newest first, then the others, the most watched first. A waiting video plays as it is.

- **One at a time.** `apps/blur-check` asks for the next, reserves the money, hands the file (the smallest size from 480 lines, without sound) to its container, which has no internet, and looks at it every minute.
  Every five minutes it asks whether the video is still wanted: one that was deleted, replaced or taken down meanwhile, or the switch turned off, ends the check, and its file goes with the container.
- **Women found:** the record says so at once, and the blurred version is ordered. What a person decided about the video is stronger. **None:** it is done, also after a new encode of the same file. **Another file** begins again.
- **Too long** (`long`): one that can't fit into what one video may cost is not begun, and one that turns out so is stopped early: once a tenth of its time is used, what it came through tells how
  long all of it would take. By the price of QA's measuring, production's $2.30 is about 1.8 hours of a talk show, 34 minutes with an audience, or 10 minutes of a crowd.
- **Failed or lost:** two checks at most, a day apart. A video without its file, or whose file can't be handed over, counts as tried, and the next one goes on; whether the file is there is asked before anything is paid.
  A container that does not start, or is lost before its check began (a deploy does that), is no try, and the next start waits 30 minutes, longer each time; the third loss in a row of the same video is one.
  After a file that could not be handed over it is always 30 minutes. Where api-videos can't say whether the file is there, the video waits on; the third time in a row that is its failure only when the next video can be asked for, as otherwise api-videos is away.
- **What a check used is counted once**, and the money for the blurred version is kept until that is made, or given back when none is ordered. An answer that is told again changes nothing.
- **No money:** nothing is asked for six hours; ten minutes when the limit could not be read. The next one on the list is never skipped for a shorter one, so up to what one video may cost can stay unused at the end of a month.
- `GET /internal/blur-videos` tells how many wait, were checked and are blurred, the hours checked this month, and lists those that were too long or failed, with the reason. `POST /internal/blur-videos/recheck`
  (`?video=` for one) lets these wait again. Where only the blurred version failed, that is made again from the places that were kept, without a new check. The money is at `GET /internal/blur-budget` of the media Worker.

## Making the blurred version

`orderVersion` (`lib/media/video-blur-make.ts`) has it made, once a check says where the women are. Until it is there, and when it can't be made,
the video plays as it is. Nothing of this runs while the switch is off.

1. The places go to a file of the private bucket (`priv/<id>/places/<rev>.json`), the video's row in `video_blur` (migration 0201) says `making`, and a
   message goes to the transcode queue. The row is written first, so a lost message is found again.
2. The media Worker asks what to make (`/internal/media/women/work`), reserves the longest it may take, and runs the container, which writes the files to the private folder.
3. It tells the end (`/internal/media/women`). The version goes on the record, and the move to the public folder follows as for an encode.

- **Every ten minutes** a job without word for two hours is sent again, the same one; where it is under way the media Worker says so (`working`), and that is no try. When nobody
  answers the last of five sendings either, the row says `failed`. A job that failed twice is tried once more after a day. One that took longer than it may (five minutes and the video's own length), or can't work, is not tried
  again. The row's `error` says why. Waiting for money, for uploads, or for a video that is in the trash, is no try.
- **Uploads go first.** One version is made at a time, in a container that no upload needs (`acquireSpare` in `slot-state.ts`), and where more than one may run, one stays free. When an upload
  needs the container all the same, or a long upload wants it as a helper, the work stops first and begins again later. The upload waits for that only, and not for the report. What it used until then counts. It waits longer after each time, from two minutes
  to about an hour, and when it has used more than the longest time of one try, it is left for a day. So a version costs at most twice that time a day, however often it is stopped. After three days that ended so it is given up, with that reason (`WOMEN_STOPPED`),
  and made again only when somebody asks for it (`recheck`).
- **New separate sound tracks:** the version is made again with them, from the same places. The one that is there plays meanwhile.
- **No clear encode is ever deleted here:** a folder that the record names, as a blurred version or as an encode, now or retired, stays whatever a report says.
- **A job that a person's decision made needless is stopped** (`stop` in the queue's message), so that only what it used until then is paid. Should that message be lost, the job asks every ten minutes
  whether it is still wanted (`/internal/media/women/wanted`), for 15 seconds at most, and an upload that needs its place does not wait for the answer. A job that stops as the video has another file leaves its row at once, so that the new one is checked next.
- **Files of a job that is not wanted any more** (a newer order, another file, a deleted video, a track taken away meanwhile) are deleted when it ends.

`apps/media/container/women.mjs` tells FFmpeg what to do. Each time stays what it is in the clear version (`-copyts`), so picture, sound, separate sound tracks and subtitles
fit as they do there; `test/women.test.ts` measures it with a flash and a beep.

- The check says where each woman is, five times a second. Her whole place is blurred from one look before she is first seen to one
  after the last, all of her way between two looks, with a margin of 8% of her longer side. A small grey picture, ten a second, carries that; its
  edge fades over two of its dots, outside of her place.
- In her place the picture is brought down to 2 dots on its shorter side. With 3 it could be made out that somebody sits there, with 18 hair and shoulders.
- The sound is copied, never encoded again.
- **The sizes are those of every video** (360p, 720p and 1080p, never above its own), from one decoding: it is what everybody sees, and slides and text in it have to stay readable on a large screen.

**What an hour of video costs**, by three openly licensed clips (`apps/blur-check`, 2027-01-01 and 02). Measured: the seconds of a container with 4 CPUs, those of the check on QA before the large model was
asked less often (next section), those of the encode on GitHub's machine, which is not the one it will run on. Calculated: every price, as seconds × $0.401 per container hour, and the hours. Left out: the start of a container, and
reading and writing the files, about a cent or two per video.

| | Check | Encode to 720p | Encode to 1080p | Check and 1080p together | Hours for production's $23 | Hours for $30 |
|---|---|---|---|---|---|---|
| Talk show | $1.28 | $0.08 | $0.20 | $1.48 | 15.6 | 20.3 |
| With an audience | $4.06 | $0.06 | $0.14 | $4.20 | 5.5 | 7.1 |
| A crowd | $13.05 | $0.09 | **$0.25** | $13.30 | 1.7 | 2.3 |

1080p takes about 2.5 times as long as 720p. That costs 8%, 2% and 1% of the hours, and is accepted for the readable text (2027-01-02).

## Asking the large model less often

The check (`apps/blur-check/container/check.py`) asks the small model about each person about twice a second, and the large one where
the small one is unsure. The large one took 59% and 73% of the time in two expensive clips. Its answer is now used again
for the same person for up to 1.2 seconds (`SAME_ANSWER`), from the earlier look that is the most alike of everybody's in the last
1.2 seconds, if that one is alike enough (`ALIKE`, 0.95) and was at this place (`SAME_PLACE`). Two people who change places are
each most like their own look at the other place, so both are asked again. Nothing is used again over a cut.

Counted on 2027-01-01 from stored answers, on people labelled by eye. The time is calculated from the number of looks and QA's times for each; the
finder's part is estimated and the age check is left out.

| | Women and girls missed | Men blurred by mistake | Time |
|---|---|---|---|
| 25 clips, before | 62 of 362 | 83 of 657 | 100% |
| 25 clips, now | 62 of 362 | 77 of 657 | 77% |
| 14 final clips, before | 63 of 172 | 21 of 219 | 100% |
| 14 final clips, now | **64** of 172 | 21 of 219 | 77% |

So one more woman was missed on the final clips, in an old film. These clips were not used to choose the rule, but had been counted before.
Tried and not taken: leaving out both models where somebody was at the place a moment ago (58% of the time, but 67 missed on the final clips), and
the int8 form of the models (the large one blurred 218 men instead of 83; both missed 152 women and girls instead of 62).

## Finding more of the people

Most women the check missed were never found as people, or were taken for "nobody". Two things changed (2027-01-02):

- **Another finder:** RF-DETR medium (COCO) instead of D-FINE medium (Objects365). It starts to follow somebody from 30% sure (`START`) and goes on from 15% (`FOLLOW`). A still picture uses only finds from 30%.
- **"Nobody" needs more:** above 90% (`NOBODY`, was 80%), and never where the answers say a woman with 60% or more (`A_WOMAN`).

Chosen on the 25 clips within two limits: at most 83 of 657 men by mistake, and no more time. Then counted once on the 14 final clips, which had been
counted before, and once on 8 fresh clips. Those were labelled by eye before any model ran on them. "Far crowd": a person under a fifth of the picture's height, in a picture with 8 or more people.

| Blurred | Before | Now |
|---|---|---|
| 25 clips, to choose by: women and girls | 305 of 362 | **331** of 362 |
| 25 clips: men, by mistake | 77 of 657 | 80 of 657 |
| 14 final clips: women and girls | 108 of 172 | **148** of 172 |
| of them big enough to recognize / far crowd | 103 of 117 / 5 of 55 | 112 of 117 / 36 of 55 |
| 14 final clips: men, by mistake | 21 of 219 | 22 of 219 |
| 8 fresh clips: women and girls | 91 of 99 | 92 of 99 |
| of them big enough to recognize / far crowd | 79 of 80 / 12 of 19 | 77 of 80 / 15 of 19 |
| 8 fresh clips: men, by mistake | 23 of 137 | **40** of 137 |
| Time, calculated: 25 / 14 / 8 clips | 100% | 98% / 98% / 88% |

- **The fresh clips do not show the gain, and show more men blurred.** The square packed with people has 32 of 87 instead of 14; the other seven together have 8 of 50 instead of 9. 37 of the 40 women gained on the final clips are in one too, a concert choir.
- 16 of the 331 and 30 of the 148 are women no earlier finder had found. They were marked by eye as points, and each counts when a blurred person's head is there; in a dense choir that can be the neighbour's.
- The time is the number of looks times QA's seconds for each, and the finder counted 20% slower than the old one, as measured on a Mac. The age check is left out.
- Still pictures, by one look on the 25 clips, both from 30%: 316 women instead of 297, and 82 men instead of 81. The rule for young girls is left out.
- Tried and not taken: D-FINE medium trained on COCO after Objects365 (325 women, but more time), D-FINE large, and RT-DETRv2. Blurring a whole far crowd was ruled out.
- Licences: RF-DETR medium, its code and weights, are Apache-2.0, which allows our commercial, hosted use. So are the D-FINE and RT-DETRv2 models that were tried. RF-DETR's Atto, Femto, Pico, XL and 2XL sizes have another licence (PML 1.0), which does not allow it for free: never change to those.

## The guard

A video's addresses are stored in many places (the record, lists, the search index, playlists), and each shows
the clear version's folder, from which its stream can be worked out. No list is changed. While the switch is
on, every JSON answer of `/api/*` and `/internal/admin/*`, an error too, passes one guard (`lib/media/blur-guard.ts`):

| The video | Its cover | Its stream | Any other file (MP4, sound track, original) |
|---|---|---|---|
| Has a blurred version | The blurred version's frame | The blurred stream | Left out |
| The same, but that version can't be given out, or the lookup failed; a copy at Bunny of no video we know, or of which can't be read whose it is | None | None | Left out |
| Any other | As it is | As it is | As it is |

- It finds our own addresses, signed or not, bare keys such as the index's `mp4Path`, and Bunny's copy, in any
  field and inside longer texts. So search results and the video sitemap name no clear file either.
- A **private** blurred stream is given only by the playback answers, which check the viewer and sign it.
- **Few answers may name the clear version** (`answerMayNameClear`), each after its own check: the switch on
  the video, `GET /api/videos/:id?for=edit` and Studio's timeline source for those who edit the video, and the
  answer to an upload of a cover or of a post's pictures, which names only what was just sent. A new one must be
  added there on purpose. They pass the guard too: clear are only that record's own files and picture fields, and only
  pictures that belong to it or that its owner uploaded. A picture named in a text never is.
- **Live messages** (chat, comments) go through the same guard before they are sent out (`websocket-notify.ts`).
- **Uploaded pictures** and imported covers have a check of their own (next section), also the cover of a video that has a blurred
  version. The blurred version's frame that an app sends back when it saves is no new cover.
- **Where the decision comes from:** what the playback code decided in the same request, from the video's own record
  (`lib/media/blur-decisions.ts`). A record kept from an earlier request (an expanded playlist, the Shorts list)
  doesn't count: the index can be newer. For other videos the search index (payload `womenBlur`, one query per answer).
  A video without a note there plays as it is. When its index write failed and waits for a repair (`index_repairs`), the record is
  read, at most 100 per answer; of the rest no file is named. Private videos are not in the index, so theirs are always read.
- **An address is read as a browser reads it** (`hostAndPath`, `plainText`), and an address inside another one
  (`https://…/?u=<ours>`) as well: the whole becomes grey unless the inner one may be shown. The work on one address has a limit;
  one that passes it is grey. A test holds a text of 100,000 characters under 50 ms.
- **No address ever becomes that of a clear stream, file or frame.**
- The play data for the apps and other sites (`GET /api/videos/:id/play`, the public Shorts) gives `null` for a `poster`,
  `hls` or `mp4` that is left out, as its schema promises: an `mp4` without a `url` would be read as an empty address.
- A `playUrl` that the guard replaces gets `blur.state` beside it, as the playback answers give it.
- If the guard itself fails, the answer is withheld (503), never sent as it was.
- Share pictures (`/thumb`, `/og`), feeds and social posts are made from these answers. Copies already at the
  edge stay up to an hour after the switch is turned on.
- Not covered yet: lists that the admin site reads from the database itself (step 9), and live streams (step 18).

## Uploaded pictures

Covers of videos, playlists and live streams, avatars, banners, and the pictures of posts. There is no switch on a
picture: where a woman is found, everyone gets the blurred copy.

Each picture has one row in SEARCH_DB `picture_blur`, under its path as in `image_owners`. Records, lists and the index
keep the address it was uploaded to; the guard replaces it in each answer (`lib/media/picture-blur.ts`, one query per
answer). The rule is `pictureShown` in `packages/shared-types/src/blur-pictures.ts`:

| The row says | Everyone gets |
|---|---|
| No row, waiting, failed, or the table can't be read | The picture as it is: at its own address, or as a public copy when its clear file is private |
| No woman | The picture: at its own address, or as a public copy when its clear file is private |
| A woman, the copy is ready | The blurred copy |
| A woman, no copy: a person just blurred it. Or a private clear file without a copy | A plain grey picture |

- Grey, not left out: an app that saves a profile would send a missing field back as "no picture". Its address names the row it stands for (`?p=`).
- A picture without a row that an answer names gets one (`waiting`), so one uploaded before is checked when it is first seen.
- A picture at another site stays as it is: we can't check what may change there.
- **Private by the row, not by the switch:** once `clear` is `private`, the clear file is only in the private bucket,
  `priv/pictures/<rev>/`. While the switch is off, and for those who edit the video, answers then give a signed address
  that ends. Until the first such picture exists nothing is changed while the switch is off, apart from one
  small query a minute. No answer waits for it: the last one known counts while it is asked again. Only the first of a
  server is given 100 ms, and then the default applies (off while `BLUR_WOMEN_LOCKED`).
- **One file, one key** (`picturePath`): the forms uploads get. An address on our image host written in any other way (dot segments, encoded
  ones, empty segments, backslashes) gets no row. Neither does an unknown one under `/pub/thumbs/` on the media host.
- **Only this environment's own files** are read for a check, moved or removed. The path says whose a file is
  (`isOwnImage` in `lib/media/imageFiles.ts`), never a row: rows can be a copy of another environment's.
- **Deleting** a picture, its post, channel or video, or erasing an account, removes the private clear file, the copy
  (from the network's cache too) and the row. All of it goes through `deleteImageFile`, `listImageFolder` and
  `erasePicturesUnder`. The row goes last, so a try that stops is done again. The private file's key is tried whatever the row says.
- **Saving:** an app sends back the addresses it was shown. Before an endpoint reads a JSON body, each copy, grey or signed
  address in it becomes the stored address again (`storedPicturesInText`); a grey one carries `?p=<clear_rev>` for this.
  It is put back only where the writer uploaded the picture, or the request edits a record that holds it. Those requests are
  listed (`EDITS` in `picture-writes.ts`); a comment, a message, a new post and anything not listed take the writer's uploads
  only. Another person's picture goes back only into a picture field, or into a text field that held it already (`fieldKind`).
  A post's edit that waits for a review counts as the post, a bulk edit has each video's own record, and a translation is asked with
  the text as it was shown. Any other address refuses the save (409), so a save never stores a copy in place of the picture, nor a wrong one. **A new
  endpoint that edits a record with pictures needs its line there.**
- **Our own servers** find a private picture through its row: the review of pictures (`apps/processor` `private-picture.ts`),
  the reviewers' page (`POST /internal/review/picture-files`), the shape check of covers, a premiere's cover, and evidence
  for child-safety cases. A report about a copy's address is about the picture it was made from (`lib/csam/resolve.ts`).
- **Posts to other networks, feeds and webhooks** are no answers. Their words go through the guard (`guardTexts`), and `picturesToSend` gives them the copies of their pictures. No post waits for a
  check; one with a woman and no copy goes out without that picture.

**The check of a picture** (`lib/media/picture-check.ts`, `apps/blur-check`; QA only so far). Every ten minutes, while the
switch is on, it is asked what waits. A container starts when 20 pictures wait or one has waited an hour, and checks them
one by one:

- It gets each file from api-videos and gives back `none`, `women` with the blurred copy, or `failed`. It has no internet
  and no key to any storage, and keeps nothing.
- **One written state, one place that changes it** (`lib/media/picture-state.ts` `changePicture`, for the check and for a person's decision; a test holds
  that). The picture's row says what it is, where its clear file lies and which copy is shown. Each public copy has a row in `picture_copies` (migration 0200): of
  which picture, `clear` or `blurred`, and `new` (being stored), `used` or `going`. It is written before the file is stored and deleted only after the file is gone from
  the bucket and every cache, and one batch changes both tables. So the picture never names a file that is not there, a blurred copy is never taken for
  the clear one, and what stops halfway is ended by the cron every minute (`finishCopies`, also while the switch is off and during a takedown).
  `kept_rev`, `drop_rev` and their `_ext` in `blur_cases` are not used any more; they stay for a rollback of the code.
- **A woman found:** the clear file is stored in the private bucket and looked
  for, the copy is stored, and the row says so, with `public_left = 1`. Only then the file at its public address is removed, with its caches (Bunny and
  Cloudflare, any query) and the share cards made from it. What is left of that is done by api-videos' cron
  (`finishRemovals`), also while the switch is off; a missing `BUNNY_API_KEY` or Cloudflare token counts as not done. Its tries have their own columns (`public_tries`, `public_next_at`), so they use up none of the check's. A step that fails keeps no other from being taken.
- An import that is tried again after the check does not store the clear file at its public address again. While the database is away this can't be told, and the import waits
  only if the switch is on or a picture is known to be private.
- **Failed** (unreadable, too large, tried too often): it is shown as it is, and its file stays where it is. One whose clear file is private gets a public copy,
  which goes, from the caches too, when a later check finds a woman. `POST /internal/blur-pictures/recheck` (`?rev=` for one) makes failed ones wait again.
  Called once, it also mends private ones that failed before such copies were made, and are grey: the next check shows them, whatever it finds. Once a day their number, that of public files that can't be removed, and that of pictures still grey after a person's blur, is one item
  on the admin's Errors page (`reportPictureTrouble`).
- Nothing waits for the check: until it ends the picture is shown as it is, and the blurred copy takes its place when a woman is found. Only on QA, pictures that were waiting with a private
  original from before this rule have no public copy and are grey until their check ends. Production has none.
- No answer: that picture is given out again after 15 minutes, four times at most, and the next one gets a new container. Only
  a picture that was looked at has a try counted. After three in a row, or a container that does not start, the run ends, and when it
  checked nothing the next ones wait 30 minutes, then an hour, up to a day.
- **No file goes without another original** (`lib/media/picture-files.ts`, the only place that deletes a picture's files; two tests hold that). The public one,
  and any copy, goes only when an original was just seen; the private one only with the picture itself, as two at work at the same time could
  otherwise each rely on the other's. So a try that stopped may leave a private original beside a public one until the picture is deleted; while the
  row says `public`, that one is the original. A copy that its own maker could not put to use goes without that look.
- **Once a day** `sweepPictureFiles` deletes the files under `priv/pictures/` and `pub/pictures/` that are older than a day and that no row names:
  what a worker that died left. A **private original** goes only after seven days in which nothing named it; when it was first found so is kept in
  `ops/picture-files-waiting.json`, outside the database. Their number, the date of the first and the day it will go are in the daily item on the Errors page.
  Right before the first deletion the rows are read again, and before each one whether it was stopped, or stopped and started again since the run began: then this run deletes nothing more and writes none of its dates. Of originals that wait and were not listed it looks for 100 a run.
  The sweep never touches the grey picture, does nothing while the switch has never been on, and deletes nothing when the
  rows can't be read or more than 100 files, or 10 public ones, have none (then the rows are wrong, for example after the database was restored, and the admin is told).
  While more than 10 private originals wait, no public copy goes either.
- **Before the database is restored to an earlier point, stop the sweep:** `POST /internal/blur-pictures/sweep?stop=1` on api-videos (X-API-Key). Pictures checked after that point
  have lost their rows, and their private file can be the last original. Start it again with `?stop=0` once their rows are back: then the seven days of each original begin again. While it is
  stopped the daily item says so, and names no day of a deletion. The stop is kept in `global_settings`, which a restore of the database does not change.
- `test/picture-files.spec.ts` runs checks, decisions, removals and a deletion in random orders with fixed seeds, with and without failing calls. After a
  change to any of them, run more: `PICTURE_SEED=100000 PICTURE_RUNS=10000`.
- A picture deleted meanwhile leaves nothing behind. A row whose file is gone is deleted before a container starts.
- GIF and WebP files that move are checked like a video and stay moving.

**Young girls:** `BLUR_YOUNG_GIRLS` in `apps/blur-check/wrangler.qa.jsonc` is the one setting. `sure` (owner, 2027-01-01): a girl
is shown only when her face says she is under 10. `cant_tell`: also when the age can't be told. In a picture, which has one
look, `sure` asks for 90% instead of 80%.

## Corrections

When the check was wrong (`lib/media/blur-corrections.ts`, SEARCH_DB migration 0198).

**Requests** (`requestCorrection`), only while the switch is on. Each is kept once per person and file, five a day per
person for everything together, and twenty of each kind per file until somebody decides, then again as many; more are answered as "joined" and change nothing, but count against the
person's day like any other (`round` -1). The team never sees those. For who sent one it is like any other: with the same fields, in the copy of their data, for as long, and gone with the account; said again when the team can hear it, it joins the list without counting twice, and takes one of the twenty places from then on (`heard_at`, migration 0204).
Reports have no end date of their own: they go with the account, the picture or the video.

| Who | Says | What happens by itself |
|---|---|---|
| The picture's owner | There is no woman in it | It joins the list. Not again once they were heard: when somebody decided after they had asked, whatever was decided. A decision that came before they ever asked takes nothing from them. Once more after it was shown and then blurred on somebody else's report; `blur` on a picture that is blurred already is no such case. Each owner (who uploaded it, who owns its channel) asks for themselves |
| Anybody | A woman is not blurred in this picture, which is shown as it is | It joins the list |
| Anybody | A man is blurred in this video (while it is blurred), or a woman is not | It joins the list |

- `POST /api/blur-requests` (signed in) takes them: a video by its id, with the second she is seen at, or a picture by the address an answer showed (its copy's too).
  `POST /api/blur-requests/states` says what to tell an owner under the own pictures: `blurred` (may ask), `asked`, `corrected` (for 14 days), `kept`, the last two once the owner was told; null for anybody else's.
  Refusals have texts of their own: `nothing_to_correct`, `picture_stays_blurred` for an owner who was heard, and `blur_requests_used_up` after five in a day. Each route has its own count per minute ([bot protection](bot-protection.md)).
- **The answer never says more than the person sees.** It is the same for a file that nobody checked yet: the report is kept, and the video is checked first once somebody on the team opens it.
  It is also the same for one under a takedown, which the team is not shown. A video that the person may not watch is not found, and neither is its cover. A live stream's cover follows the stream's own rule (`lib/live/visible.ts`).
  Who reports a picture that is blurred already, and is not its owner, gets the same answer and uses up the same place of the day, but the team is not told.
- A video without an encode of its own (no `r2.rev`, so one that was never encoded here) can be watched, but not reported (404): no check can look at it and it has no blurred version.

- Another file starts again (`source`: a picture's own, a video's upload round and the Studio edit that is played). A new encode of the same content does not.
- An owner that was only guessed from a record (`isUploadRow`) is not asked.

**Decisions** are made by reviewers, moderators and admins (`/api/blur-corrections` in admin-api, `/internal/blur-corrections`
here), also only while the switch is on: `keep` (as it is), `show`, `blur`, and for a
video `people`, person by person. Who may have to do with the file neither looks nor decides: its owner, also a guessed one, who
uploaded it, every member of its channel, and who asked. Of two decisions at the same time one is refused (`version`). It can be taken back for ten minutes, also when
another request came in since. What is under a takedown, or a video in the trash, is not in the list, takes no place in a page of it, and can't be opened.

- **Who looked and who decided** is in `blur_case_log` (for a video also who was shown or blurred, and the marks), and in the admin's audit log before anything is done; there with the video's id,
  or a hash of the picture's path. A refusal takes that row away, an answer that never came marks it `unconfirmed`. Who asked is not told to the team, only whether it was the owner.
- **The owner who asked is told** (`tellOwners`, every minute, migration 0205), and nobody else: only who said that somebody is blurred by mistake, before the decision, and owns the picture or video still. One minute after the time for an undo is over
  (`TELL_MS`), so that no notice has to be called back: an undone decision tells nobody, and of more decisions in that time only the last one is told. Until then the owner reads `asked`, and a repeat is "joined".
  The notice waits while the decision is not carried out, so for a video until its new version plays; when making that failed, the case says `failed` and `tellsOwner` stays true. It waits too while the switch is off or the file is under a takedown. What is told is what the file is then:
  `blurPictureShown`, `blurPictureKept`, `blurVideoShown`, `blurVideoPartly` (somebody is shown who was not before these decisions, `seen`, and others stay blurred), `blurVideoKept`. Who was told before that it, or some in it, is shown, and now is blurred, reads `blurPictureBlurred`
  (`blurPictureBlurredAsk` while they may ask once more) or `blurVideoBlurred`, as "it stays blurred" would not be true. The same is not told twice about the same request, and who was told that some are shown hears nothing of a later mark while they are.
  These are account notices, always on: a push and a line in the notifications list. There is no e-mail.
  A notice that could not be sent is tried again every ten minutes, and the others are sent meanwhile. After three tries in a row (`TELL_TRIES`), and after every three more, it is reported as one and the same item on the Errors page, with "Send again"; the item goes once the notice is sent, the decision is changed or undone, or another file is there.
- **Before the switch is turned on** the apps (Android, Apple, Desktop) must have the texts of these eight kinds, in English and Arabic: they write a notice's words themselves, and know none of these yet. The website has them.
- **Carrying it out:** the decision is stored first. Each step after it can be done again, and the cron finishes what
  stopped (`finishCorrections`, after 2 minutes, then 4, up to an hour). One at a time does it (`claim`, 2 minutes), and then does what was decided
  meanwhile; nothing is written once the case's `version` or `claim` changed. Takedown, trash and switch are asked again right before. While one of them forbids it the
  decision waits, and is asked again every hour. A case is counted as tried before the work, so one that dies at it doesn't block the others.
  What failed five times is in the daily item on the Errors page.
- **A picture that is shown** gets a public copy; its blurred one is kept for the way back. A picture that a person blurred is blurred as a whole, as nobody said where she
  stands: a copy of 8 dots (`picture-tiny.ts`, Cloudflare's Images binding), made in the same moment. It is grey until then, or when that fails, takes longer than 10 seconds or the picture is over 20 MB (all that the binding takes).
  The cron tries again after 2 minutes, then 4, five times in all, while the switch is on (`finishGreyPictures`), but not one under a takedown. What is still grey is in the daily item on the Errors page.
  **That binding is outside the $30 counter**, so only a person's decision may use it, with those few tries, never anything that runs by itself (a test holds that).
  When it is undone the picture is shown again, also one whose check had failed, which can then be checked again.
- **A failed picture that was checked again since** stays as that check left it: a `keep` or an undo that would have left it `failed` then changes nothing.
- **A video:** only the check's answer in `womenBlur` is changed, never its versions, so that what moves those always finds them.
- **All of a video's picture is never blurred**, by a decision neither: `blur` for a video is refused (`no_place`).
- **`people` for a video** names who is shown and who is blurred by their number in the list of the case, and marks the places of who was missed (`marks`): a time of a second to ten minutes, and a box in parts of the picture's width and height.
  What all marks of one moment blur together, with the margin and soft edge that are added around each, is at most 80% of the picture (`too_large`, `coveredBy`; a test compares it with the masks that are made). Somebody who moves gets several. The case tells when the people who reported it saw her (`at_ms`, migration 0203), and that a mark begins ten seconds before and ends ten seconds after (`marginMs`). The marks that are sent are all there are; of the people, those that are left out stay as they were decided before.
- It is kept by place and time, not by number, so that it also fits a new check of the same file: where somebody is every three seconds (300 places at most, fewer of each when a decision would be over 600,000 characters).
  In the check that was decided about that is one person alone, known by a print of the whole track (`track`), as somebody else may be at all kept places too. In a later one everybody who may be who is to be blurred is blurred, each part of a track that was split too,
  also one that begins and ends between two places (at one of the two, or on the way from one to the other); who fits at less than half of the places only around those.
  Shown is only the time between two places that follow each other, both fit one person and no second one, and have that person at one of the two in every look between them. So a woman whom a later check joins to a man's track stays blurred, also in a long video, whose places are up to half a minute or more apart.
  Where somebody else was close to him when he was decided about (they overlap by 0.2 or more at any look until the next place), the place is in `doubt` and shows nobody in a later check, which may have found only the other one. The same holds in the later check: where somebody else is nearly as close to his place (their overlap with it is less than 0.2 smaller), neither is shown. In doubt they are blurred; of an older record without places nobody is shown, and everybody is blurred.
- **`show`** is kept as "everybody is shown, and no marks" (`all`). A mark after it blurs her alone, and the video plays clear until that version is there.
- **The version is made again** (`versionForDecision`), without a new check, from the check's places and the marks (`video-blur-people.ts`); the check's own stay as they were found. A marked place gets the same margin and soft edge as every other. The case says `waits` until it is there, and the video
  plays as before until then. It counts against the $30 as every version does. Who is to be blurred wins where two decisions are about the same person. When nobody is left to blur, nothing is made and the video plays as it is.
  Nothing is paid twice: `print` is made of the places that are blurred, and where the version that plays (`made_rev`, `made_print`, migration 0203) was made from the same, that one stays. When the version is given up, the case says `failed`, and a `keep` or "Try again" orders it once more.
  The case is `done` only with the version that is ordered now: one that ends beside a newer order leaves it at `waits`.
- **Women were found, but nobody kept where** (neither order of its version could be written): a decision has the video checked again first, and waits for that. Only the decision itself orders that check, never its later tries, as each check is paid for.
- **A video that waits for its check** can't be decided about, in no way (`not_checked`), so that no report is closed before anybody could mark her. Opening its case (`check: 'waiting'`) or trying to decide makes it the next to be checked (`checkFirst`), without new tries.
- **A check that was given up** is not paid for again by opening the case: `check` says `failed`, or `long` where the video is too long for the limit. "Try again" (`recheck?video=`) has it checked next. Without it the case can be closed, and the video plays as it is; or places are marked,
  and the version is made of those alone. Until a check answers, `check` goes on saying `failed` or `long`, and "Try again" has the others looked for; then both count. An undo of those marks takes their version away too (`versionOfMarks`), also when it plays already,
  and the check is given up as before: nothing is checked anew.
- **The check that a decision ordered is given up too:** `check` says why, as above, and the next decision is carried out without one (`alone`): `keep` closes the case, and marks are made into a version alone.
- **What a person decided stays** after a later check of the same content (where people were only shown one by one, whoever a new check finds beside them is blurred), but a `keep` of a video without an answer decides nothing about it. After a
  `people` order that blurs somebody, the version made for it is taken, also where the check had found no woman.
- **A check that brings no version, or that failed,** leaves the blurred version that the same content has; it goes when a check says that there are
  no women, and with another file or Studio edit.
- `veiled`, `veiled_at` and `reported_json` in `blur_cases` are not used any more (they were for blurring a whole video after a report).
- **The check's answer on a video** is saved with `saveVideoCheck`, and with nothing else: `lib/media/video-blur-answer.ts` is the only place that
  writes it, for checks and decisions (a test holds that). A decision about the same content counts more than the check. `decided` in `womenBlur` says which decision the answer knows of, so an older one that lands late is refused. So is a
  late check of the encode before. The undo of the only decision goes back to the check's newest answer, to what it found, not to what was left of that after the decision; the places it found are kept
  also when nobody is blurred now.
- **A woman whom a later check finds beside people who were decided about:** what plays stays until the version with her is there, and the case says `waits` until then.
- **A decision while the check is at its end** (`checking`) stays `due`: the check's answer orders the one version of both.
- **An order is written only over the row it read,** and read again when that changed, so that it never takes back a newer decision.
- **Another file without an upload round of its own** (it came again after it was refused, or is of another length: `otherFile`) is counted in `blurFile`, a part of `contentOf`. So it is checked, and what was decided about the one before does not count for it.
- **Erasing:** a case goes with its picture or video (`eraseCase`), and a picture with all its copies. An account's requests go with it and
  are in its copy of its data; in a case that still waits they stay as requests of nobody. Its decisions stay without its name.

## The team's page

What the page needs beside the cases (`lib/media/blur-lists.ts`; `/api/blur-corrections` in admin-api, for the same people). All of it only while the switch is on.

- **Five views:** the open and the decided cases (above), and three lists of files (`/files?list=`): `failed` (could not be checked), `waiting` and `blurred`. Pictures and videos are together in each. The number on a view is counted by the same query as its list.
  Each file is in exactly one of them. One whose new encode can be checked now is under `waiting`, whatever became of the one before; while that encode still runs, it stays where it was. A video that is not public is there only while the team waits for it or it is being worked on.
- **Under a takedown or in the trash:** in no view, and not counted. With a video goes its cover, by the cover's path, and a picture that only an open case names (`pictureNotHeld`).
  What only the record knows is left out after it was read and is still counted; then the page says `withheld`: something can't be shown, but not what or why.
- **Pages** go on from the last file that was read (`cursor`: rank, time, and the video's id or the picture's `clear_rev`, as a path stays out of addresses). So a file that leaves the list meanwhile moves no other out of it.
- **Why one is under `failed`** (`reason`): `long` (too long for the monthly limit), `check` (the check failed), `version` (women were found, and the blurred version could not be made), `stopped` (uploads needed its place on three days).
  Under `waiting` is also what is being checked at the moment, and with the reason `making` what is being made.
- **Names:** a video's title and channel, and what a picture is and whose. `image` is the picture that everybody sees, so the blurred or the grey one, never the clear one. These answers don't pass the guard, as `look` gives the clear version: so what names a video goes through the guard's own function (`guardAnswerText`), and is signed after it. A thumbnail that nobody checked yet joins the queue by being listed, as anywhere else.
- **The numbers** (`/overview`): how many are in each view, how many were checked, the hours of video checked this month, and the month's money from the media Worker (`budget`, null when it does not answer).
- **Try again** (`POST /again`) is for what was given up, and puts it before all others. A video that is longer than the limit allows (`longestToCheck`) stays as it is and the answer is `long`.
  So does one whose check ran out of its time and was asked for once already: every check is paid for, so that is once per encode (`video_blur.again_job`). Those who raised the limit ask for all of them together (`recheck` without `?video=`), which is not held to it. `nothing` says that it was not given up, or is in line already. Two presses at once order one version. In the audit log as `blur_check_again`, only when something was put in line.

- **Who may ask:** reviewers of every kind, moderators and admins. Content and senior reviewers get no other admin route than these, the review queue and `/api/me`: `adminMiddleware` names each address of `/api/blur-corrections` that is open to them.
  So a case brings with it what its page needs: `preview` (what plays of a public video for everybody, through the guard's own function) and the names of who looked and decided, without an e-mail address. A video that is not public, or not ready yet (its first check is not over), has no `preview`: anybody on the team can make a case of any video, so it plays only after `look`, which is recorded.
- **What only a senior reviewer may open** in the review queue (an escalated review, or an appeal of one, whatever was decided) is closed here too for content reviewers, moderators and admins: the case, `look`, decision, undo, a new case and "Try again" answer 403 `senior_only`, and nothing is read or written down.
  The rule is the queue's own SQL (`seniorOnlySql` in admin-api `lib/review/queue.ts`; `lib/review/blurred-files.ts` tells which files it means). The reviews are in admin-api's database and the files in api-videos', so admin-api sends with each list and with the numbers what to leave out (`without`), and they are made without it: nothing says that something is missing.
  A video's review closes its covers too. A review of a post, an avatar or a banner does not say which files it is about, so it closes all pictures of that kind of the channel or account.
  Where a review of the file has a minor flagged, `look` asks for a fresh sign-in, as a reveal in the queue does (`lookNeedsStepUp`).
- **`file` and `encode`** of a case change with another file and with another encode. They are hashes, as a folder's name is an address of the clear version.

**The page** (admin-web `/moderation/review/women`, the tab "Women blurred" of Videos in review; `components/blur-women`, `lib/blur-box.ts`). The tab is there also while the switch is off; the page then only says so.

- **The list:** the numbers of the check and the month's money, then the five views. A view with nothing in it has no tab, except the open one and the one that is shown. A file without a case gets one when it is opened (`openBlurCase`), and not by being listed. With `withheld` it says that some items can't be shown, and nothing of why.
- **A picture:** the clear one is not on the page before somebody asks for it, and that is recorded (`look`).
- **A video:** the people the check found, each with Show or Blur, and boxes for somebody it missed. Only the people who were changed are sent, with all the boxes; nothing is sent before Save. "No woman in this video" is the decision `show`.
- **A box** is in parts of the picture, not of the player, so the bars beside a tall video do not count. It is dragged, or moved with the arrow keys and sized with Shift and the arrow keys. Its times are one second to ten minutes.
  It is drawn, and saved, only while the video shows its picture (`onVideo`, `onFailed` of the player). A time after the end is refused (`past_end`). A move with the keys is told to screen readers.
  While there is a box the browser's own controls are off, as they would cover the lower part of the picture and the corner of a box there (its handle is outside the box, so that a small one stays free); play, pause and the time are under the picture then (`PlayBar`).
- **After a decision** the page says what became of it, and for ten minutes offers only Undo. Until the case was read again nothing can be pressed.
- **When the case changes while somebody works on it:** what was changed and not saved stays, over what is saved by then (`lib/blur-draft.ts`). If only something new was reported, the page says so and Save goes on. It is not sent by itself, as the decision closes that report too.
  If somebody else decided (a new line in `log` that is not `looked`), it says that, and the changes can be saved or dropped. With another file they are gone, and it says so.
- **The clear version** is shown until anything but a report changes: a decision, another encode, or the blurred version that is ready. Then everybody's is shown again. Its address ends after some hours; "Try again" on the player asks for a new one (`look`, recorded like the first).
