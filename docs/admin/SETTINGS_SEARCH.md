# Settings in the admin search (AUN-960)

The search of the videos admin (the header box, ⌘K, the phone's bottom bar) finds every setting: each switch, number,
choice and text field, beside the pages, people, channels and videos it already found. Choosing one opens its page and
tab, opens the closed part that holds it, scrolls to it under the sticky header, puts the keyboard on its control and
highlights it for a moment.

## Where things are

| What | Where |
| --- | --- |
| Pages and sections, with who may open them | `src/lib/settings-relations.ts` (`SETTINGS_REGISTRY`) |
| The settings in each section | `src/lib/settings-search/catalog.ts` |
| What the browser gets | `GET /api/settings-search`, built by `src/lib/settings-search/build.ts` |
| Matching and order | `src/lib/settings-search/match.ts`, folding in `text.ts` |
| The jump | `src/components/settings/jump.ts`, started by `SettingAnchorFocus` in the shell |

There is no third list of settings. The catalogue is the missing level under the registry: a section's page, address
and access come from the registry; names and descriptions are the message keys the page itself shows; features, limits,
providers and tiers come from the lists the pages map over. Only related words ("trash", «سلة») are written there.

## Adding a setting

1. Mark the field with its label on the page: `data-setting="<section>.<name>"` (`setting="…"` on `Switch` and
   `LocalizedFieldPair`).
2. Add `{ name, label, help, words }` to its section in the catalogue. Use `of` when the page's own label ("Day",
   "Allowed") says nothing away from its page.
3. If a switch hides it, put `data-setting-reveals="<section>.<name>"` on the switch. If it is in a dialog, put
   `data-setting-opens="<section>"` on the button that opens the dialog.

`test/settings-search-coverage.test.ts` fails until this is done. It reads the source: a control without a mark, a mark
without an entry, an entry its page does not draw, a missing English or Arabic text, and an entry someone can find but
not open are all errors. A control that is no setting (a filter, a field of one record) is listed there with its reason.

## Rules

- **Order.** The name starts with the text, the name has it, the page or section has it, the description or a related
  word has it. Settings come before pages and people, unless the text is the start of a page's own name. The first
  eight are shown, with "Show all" for the rest.
- **Both languages** match in either interface language; أ/إ/آ/ا, ى/ي, ة/ه, diacritics, «ال» and Arabic digits are
  equal.
- **Access.** The index has only what the admin's role may open, by the rule the pages use (`canAccessSetting`).
- **No values.** The index has names, places and words, never a setting's value.
- **Speed.** The index is read when the search first opens and kept for the visit. No page carries it.
- **Links.** `?focus=<section>.<name>#<section>`: `focus` survives the sign-in redirect, and the section is where the
  link lands when the setting itself is not shown.
