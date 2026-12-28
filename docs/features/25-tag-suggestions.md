# Tags: one field, one set of rules, suggestions

**Feature ID**: 25-tag-suggestions
**Issue**: AUN-939

Every place that takes tags (upload, edit, bulk edit, templates, live; website, Studio, apps) reads
text the same way, shows tags as chips, suggests tags, finds tags in the video itself and offers each
tag in the other language.
Nothing is ever added without a tap.

## Rules

`packages/shared-types/src/tags.ts` holds them once for the server and the website. The cases every
client's tests read are in `packages/shared-types/test/fixtures/tag-rules.json` (plain JSON, no
language of its own): change a rule there first.

1. `,` `،` `;` `؛`, a tab and a new line separate tags. A space does not.
2. `#` (or `＃`) at the start, or after a space or separator, starts a new tag and is removed. A hash
   inside a word stays. In a hashtag `_` is a space.
3. Every tag is trimmed at both ends and its inner white space becomes one space. Empty tags are dropped.
4. Tags that differ only in case, tashkeel or tatweel are one tag; the first spelling is kept.
5. A tag has at most 50 characters (UTF-16 units), an item at most 30 tags.
6. Nothing is cut or lost silently: text that is too long, or beyond 30 tags, stays in the box with
   the reason, and the other tags are added. The separator after such text stays too, so the next tag
   typed never runs into it.
7. Enter, a separator, picking a suggestion, leaving the field and Save all make tags of the text.
8. Backspace in the empty box removes the last tag.

| Function | Use |
|---|---|
| `parseTagText(text, { existing })` | pasted or finished text → `{ tags, tooLong, overLimit }` |
| `splitTagDraft(text)` | text being typed → the finished part and the draft |
| `cleanTagList(input)` | what the server stores, from any client |
| `tagKey(tag)` | "the same tag" |

**On the server** (`apps/api-videos/src/lib/tagInput.ts`) every write applies the rules. Creating
(upload, batch, pull, import, live) keeps the first 30, so an upload never fails because of a tag.
Editing, templates and bulk edit refuse more than 30 (`too_many_tags` per video in a bulk edit;
removing tags is never refused).

## API

All need the channel's `video.edit` permission (channel roles, not site roles) and answer in the
usual `{ success, data }` wrapper.

- `GET /api/channels/{channelId}/tag-suggestions?q=&limit=` →
  `{ suggestions: [{ tag, language, source: "channel" | "glossary" }] }`. Without `q`: the channel's
  tags, most used first.
- `POST /api/channels/{channelId}/tag-suggestions` with
  `{ videoId?, title?: { ar?, en? }, description?: { ar?, en? }, tags? }` →
  `{ status: "done" | "pending", suggestions: [{ tag, language, source: "title" | "description" | "transcript" | "translation" }] }`,
  best first, at most 20: tags from the video's own text (below). `pending`: send the same request
  again every 3 seconds, for a minute at most. A video of another channel is `404 video_not_found`.
- `POST /api/channels/{channelId}/tag-counterparts` with `{ tags: [1–30] }` →
  `{ counterparts: [{ tag, language, counterpart, counterpartLanguage, source: "glossary" | "machine" | null }] }`
  in the order asked. `counterpart` is null when there is none.

**Admin importer.** Site roles get nothing from the channel endpoints. Admin Tools uses admin-api's
`GET` and `POST /api/admin/import/channels/{channelId}/tag-suggestions` and
`POST /api/admin/import/channels/{channelId}/tag-counterparts` (permission `imports:manage`, answers in
`{ success, result }`; a counterpart lookup and each AI job started are audited). They reach the same functions in `apps/api-videos/src/lib/tags`
through the internal admin routes. `PATCH /api/content/videos/{id}` takes `tags` too, by the same rules.

The glossary is `packages/shared-types/src/search/glossary.ts`: Islamic terms with their other
spellings, built on the search synonyms. A tag it does not know goes to the translation models
through the shared translation chain (cache, usage ledger, daily allowance per user). A failure is
an entry in the admin's Errors, and the client shows nothing.

## From this video

`apps/api-videos/src/lib/tags/from-video.ts` reads the title and description (from the request, else
the video's own) and the captions in use, one version a language (the one viewers see with its corrections since, else the newest): speech is `transcript`, a caption
translation is `translation`. It never starts a transcription. Two steps, both in
`packages/shared-types/src/video-suggestions.ts`:

1. **Word matching** (`suggestFromTranscript`) answers at once: the channel's own tags, the glossary
   and category names, then key phrases by how often and how early they come. Arabic is compared
   without tashkeel, joined particles and the article. Its cases, for clients that mirror it:
   `packages/shared-types/test/fixtures/suggest-from-transcript.json`.
2. **The queued job** `video.suggest` (`MessageType.VideoSuggest`, `apps/processor/src/suggest-tags`)
   asks the translation models once for the same text (`video_suggestion_jobs`, keyed by a hash of the
   text and channel, kept 30 days). Three retries with backoff, then the admin's Errors with Retry.
   The "AI category suggestions" switch turns it off; matching goes on.

No captions, switched off, nothing left of the day's allowance or a failure are all a plain `done`.

**Quran.** Verses are taken out of the text before either step (`readVideoText`: ornate brackets,
`{…}`, mushaf signs, the caption matcher over the Quran Foundation copy, any four words in a row of
it) and an answer that is a verse is dropped (`isQuranText`). Names of surahs and topics are fine.
Without a fresh copy, Arabic text gives names of our own only and is not sent to a model.

`video_suggestions` holds what was suggested for a video (field, source, value, score, state, who
decided and when): the format Studio, the admin and the importer share. Saving the video's tags marks
it `accepted`, `edited` or `rejected`. Deleting the video or erasing the account clears both tables.

## Website

`apps/web/src/components/tags/TagField.tsx` is the only tag input. A form keeps
`{ tags, draft }` (`lib/tags/field.ts`) and calls `commitTags` on Save; `tagProblem` says when text is
left that can't be a tag. `choices` gives a fixed list instead of suggestions (tags to remove in a
bulk edit). With nothing typed no list opens: the channel's most used tags (or the `choices`) are chips
under the box, eight at most, after the other offers. The list opens while typing, always below the box
(`popupBelow`; the page scrolls to make room). What is typed starts beside the last chip, on the page's
side, in either language. `lookWhenUsed` waits for the first focus (batch upload rows).
The offers (`TagSuggestions.tsx`) take the height of one group, its heading and one line of tags, from the first
paint, so the page never moves when they arrive. The group that comes first fills that row and keeps the first place;
other groups and lines wait behind "Show more" until the person opens them or uses the field. "Looking for more…" shows
only once the search has taken half a second. With nothing to offer, a short line says suggestions come as they type.
`video` turns on the "From this video" group (`hooks/useTagsFromVideo.ts`): on the edit,
upload and live forms, and in a batch upload's rows once their field is used. It shows ten at a time;
the next follow as these are added or dismissed. Each says where it was found. On a live stream's forms (`isStream`) the group is
"From the title and description". Words: `packages/shared-types/src/i18n-tags.ts`.

## Tests

- `packages/shared-types/test/tags.test.ts`, `apps/web/src/lib/tags/__tests__/field.test.ts`: the shared cases.
- `apps/api-videos/test/tags.spec.ts`: every write path, both endpoints, an outsider refused.
- `packages/shared-types/test/video-suggestions.test.ts`, `apps/api-videos/test/tags-from-video.spec.ts`,
  `apps/processor/src/__tests__/suggest-tags.test.ts`: tags from the video; the model is a mock.
- `apps/web/src/components/tags/__tests__/TagField.test.tsx`: the field.
- `apps/web/e2e/release/studio-tag-box.spec.ts`: the editor in English and Arabic.
