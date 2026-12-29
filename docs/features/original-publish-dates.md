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
