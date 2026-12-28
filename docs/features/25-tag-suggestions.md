# Tags: one field, one set of rules, suggestions

**Feature ID**: 25-tag-suggestions
**Issue**: AUN-939

Every place that takes tags (upload, edit, bulk edit, templates, live; website, Studio, apps) reads
text the same way, shows tags as chips, suggests tags and offers each tag in the other language.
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

Both need the channel's `video.edit` permission (channel roles, not site roles) and answer in the
usual `{ success, data }` wrapper.

- `GET /api/channels/{channelId}/tag-suggestions?q=&limit=` →
  `{ suggestions: [{ tag, language, source: "channel" | "glossary" }] }`. Without `q`: the channel's
  tags, most used first.
- `POST /api/channels/{channelId}/tag-counterparts` with `{ tags: [1–30] }` →
  `{ counterparts: [{ tag, language, counterpart, counterpartLanguage, source: "glossary" | "machine" | null }] }`
  in the order asked. `counterpart` is null when there is none.

**Admin importer.** Site roles get nothing from the channel endpoints. Admin Tools uses admin-api's
`GET /api/admin/import/channels/{channelId}/tag-suggestions` and
`POST /api/admin/import/channels/{channelId}/tag-counterparts` (permission `imports:manage`, answers in
`{ success, result }`, the POST audited). They reach the same functions in `apps/api-videos/src/lib/tags`
through the internal admin routes. `PATCH /api/content/videos/{id}` takes `tags` too, by the same rules.

The glossary is `packages/shared-types/src/search/glossary.ts`: Islamic terms with their other
spellings, built on the search synonyms. A tag it does not know goes to the translation models
through the shared translation chain (cache, usage ledger, daily allowance per user). A failure is
an entry in the admin's Errors, and the client shows nothing.

## Website

`apps/web/src/components/tags/TagField.tsx` is the only tag input. A form keeps
`{ tags, draft }` (`lib/tags/field.ts`) and calls `commitTags` on Save; `tagProblem` says when text is
left that can't be a tag. `choices` gives a fixed list instead of suggestions (tags to remove in a
bulk edit). With nothing typed no list opens: the channel's most used tags (or the `choices`) are chips
under the box, eight at most, after the other offers. The list opens while typing, always below the box
(`popupBelow`; the page scrolls to make room). What is typed starts beside the last chip, on the page's
side, in either language. `lookWhenUsed` waits for the first focus (batch upload rows). Words: `packages/shared-types/src/i18n-tags.ts`.

## Tests

- `packages/shared-types/test/tags.test.ts`, `apps/web/src/lib/tags/__tests__/field.test.ts`: the shared cases.
- `apps/api-videos/test/tags.spec.ts`: every write path, both endpoints, an outsider refused.
- `apps/web/src/components/tags/__tests__/TagField.test.tsx`: the field.
- `apps/web/e2e/release/studio-tag-box.spec.ts`: the editor in English and Arabic.
