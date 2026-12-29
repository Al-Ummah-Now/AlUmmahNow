# Original publish dates of imported videos

Lists sort by `publishedAt` (else the upload). An imported video keeps the date it first came out, so a
channel shows its imported videos in their original order, newest first, on every list and in every app.

## Where the date comes from

| Import | Field |
|---|---|
| Import tool: a past `publishAt` in `POST /api/admin/import/items/:id/sidecars` | `originalPublishedAt` on the video record |
| Move from YouTube in Studio | `importedFrom.publishedAt` |

`apps/api-videos/src/lib/published.ts` has the rules:

- The video is or was public: `publishedAt` becomes the original date at once. The attach job does this
  before the video is processed.
- The video is private, unlisted or still processing: `publishedAt` becomes the original date when it
  becomes public.
- A person chose a date here (a schedule that was released, or a premiere): that date is `publishedAt`.
- A date before 14 February 2005 is left out, with the warning `original_date_too_old`.
- A date ahead schedules the video, as before. A schedule that passed while the video was processed is
  left out with `schedule_too_soon`; it does not become an original date.

## What follows from it

- The index row's `created_at` is `publishedAt`, so it follows the record. Equal dates are ordered by id.
- Subscribers are not told about a video with an original date (`isAnnounceable`), unless a person
  scheduled it here.
- "New since your last visit" and the "Published on" text read `publishedAt`. Ranking keeps using
  `addedAt` (the upload) for what is new on the platform.
- JSON-LD `uploadDate` is YouTube's date, else `publishedAt`.
- `originalPublishedAt` is server only: no public response has it.

## Videos imported before this rule

Imports of a channel, or one batch, have "Use original dates" (admin, `/imports/original-dates`).
`apps/api-videos/src/lib/admin/originalDates.ts` runs it as the admin job `import.original-dates`, in
steps of 40 videos, with the queue's retries; a run that gives up is on the Errors page with Retry.

1. **Check** changes nothing. It puts every video in one list: the date will change, already right, date
   set by a person, no known date, or gone.
2. **Use original dates** changes the videos of the first list. Videos with a date set by a person (a
   schedule or a premiere set here) are included only when the admin ticks that box; it starts off.
3. **Undo** puts back the dates from before the run. A date that changed after the run is kept, and listed.

The original date is `originalPublishedAt`, else `importedFrom.publishedAt`, else the past `publishAt`
the import tool sent at the time (admin-api reads it from the audit log). A video with none of these is
listed with its file name; running the import tool on the same folder again sends its date
(`publishAt` on `POST /api/admin/import/items/:id/existing-sidecar`), without uploading the video again.

Each step can run twice with the same result: a run stores the date before and after for each video.
Apply and undo are in the audit log (`original-dates:apply`, `original-dates:undo`).
