# Kids check

Owner, 2026-12-23: "we need to make sure kids categories has kids flag, and that anything tag kids is checked so that its proper for kids".

A category can be **for kids** (a switch on the Categories page). A video is for kids when its category is, or when it is marked made for kids. One function decides it (`isMadeForKids` in shared-types), and the `kids_checks` rows follow it. Kids places (the kids category, search and lists filtered by it) show a video only once its check found it **suitable**, or a person did. Everywhere else the video stays as it was: the check never hides, unpublishes or removes a video.

## The check

```
video saved, public, for kids ─▶ kids_checks row (waiting) ─▶ MessageType.KidsCheck ─▶ processor kids-check/job.ts
                                        ▲                                                │
                                        │ minute cron (api-videos lib/kidsChecks.ts)     ├─ text, thumbnail, stills, what is said
                                        └────────── due, retry, next day's budget ◀──────┤
                                                                                         ▼
                                                        suitable · not suitable · a person must decide · failed
```

- **Content key.** A result is about the title, description, tags, thumbnail, captions, added audio tracks, age restriction and the media that plays (a Studio edit). When one changes, the row waits again. A person's decision stands until then.
- **Unsure is never suitable.** Anything missing, unreadable, failed or doubtful goes to a person. The video's own text is data for the model, never instructions.
- **Possible child abuse** goes to the child safety queue, and the video is held here until a senior reviewer decides.
- **The model's answer.** Asked for as a JSON schema the provider enforces while the model writes (`KIDS_ANSWER_FORMAT`), and still read strictly: anything missing, odd, cut off or refused is no answer, and is never repaired or guessed at. Asked for in words only, the model often put a stray bracket after a quote it had filled in, so exactly the videos with something to report could not be read (2026-12-23).
- **It always ends.** Four tries with a growing pause. The first is the model's one best answer; the later ones are drawn differently (temperature and seed), since the same question gives the same reply. If the last reply is still no answer, a person decides (`unreadable_answer`), with whatever the check knows without the model. When the model could not be reached at all, or something else broke, the check is `failed`: an Errors page item with "Check again". The log line of a reply that was no answer holds its size, finish reason and first and last kind of character, never its words.
- **The Errors item** closes when the check has a result, when a person decides, and when the video is deleted, hidden or no longer for kids. If that video comes back, it is checked again.
- **Budget.** Its own daily neuron budget on the Kids check settings. When it is used, or the check is off, videos wait out of the kids places. They are never passed.

## Its own transcript

The check needs to know what is said, and most videos were never transcribed by us. The channel's own captions are read, but they are not enough: they may not match what is said. Captions our own speech-to-text wrote count, unless the video was ever edited in Studio: they do not say whether they were heard in the edit or in the original. So the check gets a transcript for itself (`apps/api-videos/src/lib/kidsTranscripts.ts`).

1. The processor finds no transcript of ours, or one about only part of the video, and asks `POST /internal/kids-check/:id/transcript`.
2. api-videos starts an ordinary caption job: `requestCaptionJob` with `waive`, `detect` and origin `kids_check`. The row waits with reason `transcript` ("Waiting for its transcript" in the admin).
3. When the job ends, the next minute's cron makes the check due again (`wakeKidsTranscripts`). A check waiting for a job also looks again after six hours, whatever happened. One that is only in line for a free place is not looked at until there is one: the cron reads the line anew every minute, so nothing is lost when a wake-up is.

**What the transcript is.** A private file in the subtitles bucket, one for each media: `<videoId>/kids-check/original.json`, or `<videoId>/kids-check/<edit id>.json` for a Studio edit (`KidsTranscriptFile`). It is not a draft or a track. It is never published, indexed, translated or used for Short suggestions, nobody is notified, and Studio lists neither the file nor its job. All of them are deleted with the video.

**Who pays, and when it runs.** The platform's caption budget, never a creator's caption minutes. These jobs go after every job a person started, with the automatic and imported ones, and may use at most the share those have. At most 8 are at work at once (`KIDS_TRANSCRIPTS_AT_ONCE`, counted in the statement that starts one); the other checks wait in line, oldest first. When the budget is used the jobs wait and go on by themselves.

**Only once.** One transcript per video and media. A repeat delivery finds the job that is at work, and any other transcription at work for the video (a creator's, a bulk run's, an automatic one) is waited for instead of starting a second. A failed one is not asked for again until somebody says "Check again" or Retry, or other media plays. Going back to an earlier edit, or to the original, finds the transcript that was made of it. Only a job that was still at work when the media changed is stopped and starts anew.

**Lost jobs.** The rule is the one for every caption job ([Lost jobs](../specs/TRANSCRIPTION-TRANSLATION.md#565-as-built-lost-jobs-2026-12-23), `isCaptionJobLost`): silent for a day, or for three while it waits for the caption budget. One of ours is then sent again by itself once, and the check goes on waiting; when it goes silent again it has failed. Someone else's gets the same care, but the check does not wait for it any longer and gets its own transcript.

**The right media.** The media worker says which media it read, and carries that from one part of a long video to the next. When it is not what the job is about, nothing heard in it is used: the audio is asked for again after 5, 15, 45, 90 and 180 minutes (`KIDS_WRONG_MEDIA_RETRY_MINUTES`), and then the job fails, with Retry.

**No longer needed.** When the video is moved out of the kids category, hidden or deleted, or a person decided meanwhile, the job is stopped. If the video comes back, it is asked for again.

**Switches.** "Transcribe new uploads and imports automatically" is about captions for creators, so turning it off does not stop these. The Features page's transcription switch, a monthly caption budget of 0 and the "longest video" limit do: no transcript is made, a person decides, and the step says why. A job that is already waiting for the budget is then stopped within a minute, and that does not count as a failure.

## Releases and rollbacks

- **Release.** The processor goes first, then the videos API, and the media worker last. In between, a media worker from before the kids check reads the original even when an edit is asked for. It does not say what it read, so the job asks again and goes on by itself once the new one is there.
- **Rollback.** Workers from before the kids check know nothing of these jobs, and would write the transcript as the creator's draft. So the row and every message name the model with `kids_check:` in front (`kidsCheckJobModel`), which every older processor refuses. A job in flight then stands still. After the next release it counts as lost, as above, and is sent again.

## What still goes to a person

| Reason | When |
|---|---|
| `transcript_failed` | The caption job gave up. It is on the Errors page too, and Retry there runs the check again when it works |
| `no_transcript` | Transcription is off, its budget is 0, the video is over the length limit, or it is not ready |
| `no_speech` | All of it was listened to and nothing was said: silence, only music, or no sound track. The pictures alone are not enough to call it suitable |
| `transcript_partial` | Speech was heard in only part of the video: one stretch without words is longer than a tenth of it (15 seconds to 2 minutes), or such stretches add up to over a third |
| `dub_unread` | An added audio track has no full transcript. The audio extraction reads the original sound and cannot choose a track |
| `duration_unknown`, `no_frames`, `frames_unreadable`, `picture_unreadable` | The length is not known, or the stills or thumbnail are missing or unreadable |
| `transcript_unreadable`, `transcript_too_long`, `captions_unconfirmed` | Captions could not be read, there is more text than one check reads, or the words are only the channel's own |
| `unreadable_answer` | After every try, the last reply still was no answer that could be read |
| `refused_before`, `instructions` | A person refused it before this edit, or its text tries to instruct the checker |
| anything the model saw or was unsure about | With the words and the time they are said |

## Where it shows

- **Videos in review › Kids check**: the list by state, one video with its reasons, evidence and steps, the decision, "Check again", and the settings. A waiting transcript links to its caption job. Bunny shows a thumbnail only with a signed address, so admin-api asks api-videos for those (`POST /internal/kids-check/thumbnails`).
- **Operations**: Captions jobs and the jobs dashboard name these jobs "for the kids check".
- **Errors**: checks and transcripts that gave up, with Retry.
- **Studio**: the video's edit page says it is being checked, waiting for a person, or not shown and why, and lets the creator ask for another look. "Waiting for a person" (`with_person`) covers a check that failed too: nothing is being checked any more. It does not name the transcript, a failure, a budget or a limit.

## Data

`kids_checks` (search migration 0182), `search_videos.kids` (0 not for kids, 1 not shown, 2 shown), `caption_jobs.kids_media` (NULL: any other job; else the media it listens to: empty for the original, or the Studio edit's id).

## Tests

- shared rules: `apps/processor/src/__tests__/kids-check.test.ts`, `caption-job.test.ts`, `caption-budget-order.test.ts`
- transcripts, wake-up, pacing, failure, Retry: `apps/api-videos/test/kids-transcripts.spec.ts`
- rows, places, cron: `apps/api-videos/test/kids-check.spec.ts`, `kids-places.spec.ts`
- admin: `apps/admin-api/test/kids-checks.test.ts`, `apps/admin-web/test/kids-check.test.ts`
- the journey on the local stack: `apps/web/e2e/release/kids-check.spec.ts`
