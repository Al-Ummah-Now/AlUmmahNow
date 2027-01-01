# Women blurred in videos

Women in videos are blurred for every viewer, and a switch on the video shows them for that video only.
Spec: wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`. The feature is behind the `blurWomen` switch
([feature switches](feature-switches.md)): **off everywhere**, and the admin API refuses to turn it on
while videos are not checked.

## What exists now

| Piece | Where |
|---|---|
| The record of a video's check and the rule for which version plays | `packages/shared-types/src/blur-women.ts` |
| The switch and the refusal to turn it on | `feature-registry.ts`, `apps/admin-api/src/lib/feature-preconditions.ts` |
| What the API gives out: one decision, `choosePlayback` | `apps/api-videos/src/lib/media/playback.ts`, `src/lib/blur-women.ts` |
| No clear address in any answer | `apps/api-videos/src/middleware/blur-guard.ts`, `src/lib/media/blur-guard.ts` |
| The clear version, after the viewer used the switch on the video | `POST /api/videos/:id/clear-playback` (`endpoints/video/videoPlayback.ts`) |

Nothing checks a video or makes a blurred version yet. While the switch is off every answer is the same
as before.

## The record

`womenBlur` on the stored video, next to `r2`:

- `of`: the clear rendition it belongs to. After a new file or a new encode its blurred versions go on
  playing until the new one has its own; its "no woman" no longer counts.
- `veil`: the version with the whole picture blurred, there before the check ends.
- `result`: `women` or `none`; missing while the check runs, waits or has failed.
- `blurred`: the version with only the women blurred.

Two duties of whoever writes it:

- **A change of visibility** that moves `r2` to the other folder moves `veil` and `blurred` too, in the same write.
  Until that exists a video made private stops playing while the switch is on, and its public blurred files stay
  reachable at their old address: a condition of the lock.
- **A new encode** goes on the record together with its own `veil`. A video with women would go on with the
  blurred version before; one without women has none, and would stop.

## While the switch is on

- `GET /api/videos/:id`, playlists, the play queue, the player's fallback, other sites' player and the admin's
  player get only the blurred version, in `playUrl` and `sources`, so apps already installed are right too.
- `blur: { state }` says what is blurred: `women` (show the switch) or `all` (the whole picture, no switch).
  Missing: nothing is blurred.
- Only `POST /api/videos/:id/clear-playback` names the clear version. An app calls it when the viewer uses the
  switch, never ahead of time, and does not keep the answer: a replay starts blurred.
- Bunny holds no blurred version, so it is not offered for a video whose picture is blurred.
- The clear MP4 (downloads, X, other sites' preview) and the separate sound tracks in the clear folder are not
  given out either, until blurred twins exist.
- People who may edit the video still get its clear files in the editor (`?for=edit`).

A new answer that names a media file must go through `choosePlayback`, or ask `clearIsHidden` first.

**Where the clear files lie** (`desiredAccess`, per encode). Once a video has a record, its clear files are in the
private folder, `priv/<id>/<rev>/`, and every address to them is signed and ends. Only the encode in which the
check found no woman goes to the public folder. This goes by the record, not by the switch, so the files are
private before the switch is turned on; the video plays as before. What follows from it:

- While the switch is on, a video without a record gets one (`{ of: <its encode> }`) when its first encode is
  queued, so its files are never public before the check.
- A new encode of a checked video is private until it is checked itself.
- An older public encode is removed as soon as the record is written, without the usual wait.
- A download is a signed address for `video.mp4` alone. There is no public MP4 then: search engines and the
  video sitemap get none.

**Still open, and why the switch is locked:** the conditions are in the spec, §12. A video without a record still
has its files in the public folder; the check of the library writes the records.

## Which version plays (`blurPlay`)

| The record says | Plays | Switch on the video |
|---|---|---|
| No woman found | The clear version | No |
| A woman found, blurred version ready | The blurred version | Yes |
| Check waiting, running or failed | The whole picture blurred | No |
| A blurred version of the encode before | That one | As before |
| Nothing, or damaged | Nothing | No |

A doubt always gives more blur, never the clear version.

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
- Each kind of job stops at its part of the month's total, whoever spent it (`CEILING`): checks of videos at 70%, uploaded
  pictures at 85%, and the whole-picture blur, without which a new video would show nothing, at 100%.
- Anything unreadable or lost counts as spent, and then nothing starts.
- `GET /internal/blur-budget` on the media Worker tells the month's use. Storage and requests are not in it.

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

## The guard

A video's addresses are stored in many places (the record, lists, the search index, playlists), and each shows
the clear version's folder, from which its stream can be worked out. No list is changed. While the switch is
on, every JSON answer of `/api/*` and `/internal/admin/*`, an error too, passes one guard (`lib/media/blur-guard.ts`):

| The video | Its cover | Its stream | Any other file (MP4, sound track, original) |
|---|---|---|---|
| Women blurred | The blurred version's frame | The blurred stream | Left out |
| Check waiting, running or failed | The frame with the whole picture blurred | The stream with the whole picture blurred | Left out |
| No woman found | The automatic frame | As today | As today |
| No record of a check, or a lookup failed | None | None | Left out |

- It finds our own addresses, signed or not, bare keys such as the index's `mp4Path`, and Bunny's copy, in any
  field and inside longer texts. So search results and the video sitemap name no clear file either.
- A **private** blurred stream is given only by the playback answers, which check the viewer and sign it.
- **Few answers may name the clear version** (`answerMayNameClear`), each after its own check: the switch on
  the video, `GET /api/videos/:id?for=edit` and Studio's timeline source for those who edit the video, and the
  answer to an upload of a cover or of a post's pictures, which names only what was just sent. A new one must be
  added there on purpose. They pass the guard too: clear are only that record's own files and picture fields, and only
  pictures that belong to it or that its owner uploaded. A picture named in a text never is.
- **Live messages** (chat, comments) go through the same guard before they are sent out (`websocket-notify.ts`).
- **Uploaded pictures** and imported covers have a check of their own (next section). A cover nobody checked yet gives way
  to the video's own frame, also on a video without women. A stand-in that an app sends back when it saves is no new cover.
- **Where the decision comes from:** what the playback code decided in the same request, from the video's own record
  (`lib/media/blur-decisions.ts`). A record kept from an earlier request (an expanded playlist, the Shorts list)
  doesn't count: the index can be newer. For other videos the search index (payload `womenBlur`, one query per answer).
  The index can be behind: when it has no note, its write failed and waits for a repair (`index_repairs`), or the address names a version it does not know, the record is read,
  at most 100 per answer. Private videos are not in the index, so theirs are always read.
- **An address is read as a browser reads it** (`hostAndPath`, `plainText`), and an address inside another one
  (`https://…/?u=<ours>`) as well: the whole becomes grey unless the inner one may be shown. The work on one address has a limit;
  one that passes it is grey. A test holds a text of 100,000 characters under 50 ms.
- **No address ever becomes that of a clear stream or file.** Only where no woman was found does the video's own frame stand in
  for a picture nobody checked.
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
| No woman | The picture: at its own address, or as a public copy when its clear file is private |
| A woman, the copy is ready | The blurred copy |
| Waiting, failed, no row, or the table can't be read | A video's cover: the video's own frame. Anything else: a plain grey picture |

- Grey, not left out: an app that saves a profile would send a missing field back as "no picture". Each grey address names what
  it stands for: `?p=` the row, or without a row `?n=`, a keyed hash of the address, which does not tell it and is the same wherever the picture stands (`greyNamer`).
- A picture without a row that an answer names gets one (`waiting`), so one uploaded before is checked when it is first seen.
- An avatar or banner at another site is grey: we can't check what may change there. Our own CMS's pictures are trusted.
- **Private by the row, not by the switch:** once `clear` is `private`, the clear file is only in the private bucket,
  `priv/pictures/<rev>/`. While the switch is off, and for those who edit the video, answers then give a signed address
  that ends. Until the first such picture exists nothing is changed while the switch is off, apart from one
  small query a minute. No answer waits for it: the last one known counts while it is asked again. Only the first of a
  server is given 100 ms, and then the default applies (off while `BLUR_WOMEN_LOCKED`).
- **One file, one key** (`picturePath`): the forms uploads get. An address on our image host written in any other way (dot segments, encoded
  ones, empty segments, backslashes) is grey and gets no row. So is an unknown one under `/pub/thumbs/` on the media host.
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
- **Posts to other networks, feeds and webhooks** are no answers. Their words go through the guard (`guardTexts`), and `picturesToSend` gives them the copies of their pictures; a post whose
  picture waits for its check is tried again later, and one whose check failed goes out without that picture.

**The check of a picture** (`lib/media/picture-check.ts`, `apps/blur-check`; QA only so far). Every ten minutes, while the
switch is on, it is asked what waits. A container starts when 20 pictures wait or one has waited an hour, and checks them
one by one:

- It gets each file from api-videos and gives back `none`, `women` with the blurred copy, or `failed`. It has no internet
  and no key to any storage, and keeps nothing.
- **A woman found:** the copy is named in the row and stored, the clear file is stored in the private bucket and looked
  for, and the row says so, with `public_left = 1`. Only then the file at its public address is removed, with its caches (Bunny and
  Cloudflare, any query) and the share cards made from it. What is left of that is done by api-videos' cron
  (`finishRemovals`), also while the switch is off; a missing `BUNNY_API_KEY` or Cloudflare token counts as not done. A step that fails keeps no other from being taken.
- An import that is tried again after the check does not store the clear file at its public address again. While the database is away this can't be told, and the import waits
  only if the switch is on or a picture is known to be private.
- **Failed** (unreadable, too large, tried too often): it stays grey and its file stays where it is.
  `POST /internal/blur-pictures/recheck` (`?rev=` for one) makes failed ones wait again. Once a day their number, and that of public files that can't be removed, is one item
  on the admin's Errors page (`reportPictureTrouble`).
- Between the upload and the check the clear file is at its own address, which only the uploader was told.
- No answer: that picture is given out again after 15 minutes, four times at most, and the next one gets a new container. Only
  a picture that was looked at has a try counted. After three in a row, or a container that does not start, the run ends, and when it
  checked nothing the next ones wait 30 minutes, then an hour, up to a day.
- **No file goes without another original** (`lib/media/picture-files.ts`, the only place that deletes a picture's files; two tests hold that). The public one,
  and any copy, goes only when an original was just seen; the private one only with the picture itself, as two at work at the same time could
  otherwise each rely on the other's. So a try that stopped may leave a private original beside a public one until the picture is deleted; while the
  row says `public`, that one is the original. A copy that its own maker could not put to use, and that nothing names any more, goes without that look.
- **Once a day** `sweepPictureFiles` deletes the files under `priv/pictures/` and `pub/pictures/` that are older than a day and that no row and no case names:
  what a worker that died left. It never touches the grey picture, does nothing while the switch has never been on, and deletes nothing when the
  rows can't be read or more than 100 files have none (then the rows are wrong, for example after the database was restored, and the admin is told).
- `test/picture-files.spec.ts` runs checks, decisions, removals and a deletion in random orders with fixed seeds, with and without failing calls. After a
  change to any of them, run more: `PICTURE_SEED=100000 PICTURE_RUNS=10000`.
- A picture deleted meanwhile leaves nothing behind. A row whose file is gone is deleted before a container starts.
- GIF and WebP files that move are checked like a video and stay moving.

**Young girls:** `BLUR_YOUNG_GIRLS` in `apps/blur-check/wrangler.qa.jsonc` is the one setting. `sure` (owner, 2027-01-01): a girl
is shown only when her face says she is under 10. `cant_tell`: also when the age can't be told. In a picture, which has one
look, `sure` asks for 90% instead of 80%.

## Corrections

When the check was wrong. So far only the server side (`lib/media/blur-corrections.ts`, SEARCH_DB migration 0198): there
is no address for people's requests and no screen yet.

**Requests** (`requestCorrection`), only while the switch is on. Each is kept once per person and file, five a day per
person for everything together, and twenty of each kind per file until somebody decides, then again as many; more are answered as "joined" and change nothing.

| Who | Says | What happens by itself |
|---|---|---|
| The picture's owner | There is no woman in it | It joins the list. Not again after somebody decided about this picture, but once more when it was blurred after somebody else's request, until somebody decides `show` |
| Anybody | A woman is not blurred in this picture | It joins the list |
| Anybody | There is no woman in this video, or one is not blurred | It joins the list. "Not blurred" also blurs the whole video until somebody decides, if it has its whole-picture blur, and only as long as nobody has ever decided about this file |

- On the whole platform requests blur 20 videos a day (`BLURS_A_DAY`). One above that goes to the top of the list and blurs nothing.
- Another file starts again (`source`: a picture's own, a video's upload round and the Studio edit that is played). A new encode of the same content does not.
- An owner that was only guessed from a record (`isUploadRow`) is not asked.

**Decisions** are made by reviewers, moderators and admins (`/api/blur-corrections` in admin-api, `/internal/blur-corrections`
here), also only while the switch is on: `keep` (as it is now; before the first decision, as it was before a request blurred it), `show`, `blur`, and for a
video `people`, person by person. Who may have to do with the file neither looks nor decides: its owner, also a guessed one, who
uploaded it, every member of its channel, and who asked. Of two decisions at the same time one is refused (`version`). It can be taken back for ten minutes, also when
another request came in since. What is under a takedown, or a video in the trash, is not in the list and can't be opened.

- **Who looked and who decided** is in `blur_case_log`, and in the admin's audit log before anything is done; there with the video's id,
  or a hash of the picture's path. A refusal takes that row away, an answer that never came marks it `unconfirmed`. Who asked is not told to the team, only whether it was the owner.
- **Carrying it out:** the decision is stored first. Each step after it can be done again, and the cron finishes what
  stopped (`finishCorrections`, after 2 minutes, then 4, up to an hour). One at a time does it (`claim`, 2 minutes), and then does what was decided
  meanwhile; nothing is written once the case's `version` or `claim` changed. Takedown, trash and switch are asked again right before. While one of them forbids it the
  decision waits, and is asked again every hour; a clear copy that had to go is still removed. A case is counted as tried before the work, so one that dies at it doesn't block the others.
  What failed five times is in the daily item on the Errors page.
- **A picture that is shown** gets a public copy; its blurred one is kept for the way back. A clear copy that has to go is named in the case
  (`drop_rev`) until it is deleted and out of the network's cache. A picture that a person blurred has no blurred copy and is grey.
- **A video:** only the check's answer in `womenBlur` is changed, never its versions, so that what moves those always finds them.
- **People in a video:** the order is stored and stays `waits`, as nothing makes new versions of a video yet. Where somebody was missed, the whole
  video is blurred until then.
- **The check's answer on a video** is saved with `saveVideoCheck`, and with nothing else: `lib/media/video-blur-answer.ts` is the only place that
  writes it, for checks and decisions (a test holds that). A decision about the same content counts more than the check, and a video that a
  report blurred stays blurred until somebody decides. `decided` in `womenBlur` says which decision the answer knows of, so an older one that lands late is refused. So is a
  late check of the encode before. The undo of the only decision goes back to the check's newest answer.
- **Erasing:** a case goes with its picture or video (`eraseCase`), with the copies kept for it. An account's requests go with it and
  are in its copy of its data; in a case that still waits they stay as requests of nobody. Its decisions stay without its name.
