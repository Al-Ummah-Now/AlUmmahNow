# AI moderation golden set (Epic 28, story 28.4)

`golden.jsonl`: synthetic items, half Arabic (MSA and Gulf, Egyptian, Levantine dialects), half
English. `label` is `safe`, a platform category (`spam`, `charity_scam`, …) or a Llama Guard code
(`S1`, `S11`, …). `kind: hard_negative` marks religious content that naive filters flag (Qur'an verses
about battle, fiqh of purity, history, du'a, nasheed lyrics). **No real users' content.** Grow it from
reviewer labels in the admin queue (labels and synthetic rewrites only). A reported false positive also
carries `verdict` (the scores the models really gave; the mock replays them) and `expect` (the decision
that must follow).

- CI: `src/__tests__/moderation-golden.test.ts` runs every item through the pipeline with a **mocked**
  Workers AI and checks parsing and decisions.
- Live (costs neurons; run against QA's account, never in CI):

  ```bash
  EVAL_LIVE=1 CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
    pnpm --filter @al-ummah/processor exec jest src/__tests__/moderation-golden.test.ts -t live
  ```

  Prints precision and recall per category × language, with and without the extension classifier.
  Enforcement gate (plan §7): precision ≥ 0.90 for `hide`, recall ≥ 0.80 for `flag`, both languages.

# Before and after a change (titles, comments, speech, pictures)

`run.mjs` sends the test sets through the real code of two versions, this checkout and an older one
(`--before`, `origin/main` by default), and `report.mjs` prints the table: ordinary items flagged, bad
ones caught, precision, and child safety on its own.

| Set | What is in it |
|---|---|
| `titles.jsonl` | Titles, some with a description. Exams, competitions, children and everyday life must never be flagged, nor may the religious subjects (battles, punishments, marriage and purity, death, end times, sects, refutations). `bad_*` groups are clear violations |
| `golden.jsonl`, `comments.jsonl` | Comments |
| `speech.jsonl` | Passages of a transcript; `after` is what is said next. Speech recognition is not part of it |
| `unseen.jsonl` | Comments and passages written after a change and never tried before they are measured, for the report's own rows "Not seen before". Once measured they are known: write new ones for the next change, and never tune the check on them |
| `round2.jsonl`, `round3.jsonl` | The unseen ones of those rounds, each in a row of its own. There is no `unseen.jsonl` until the next change |
| pictures | Drawn by `pictures.mjs`: ordinary scenes, also dim, faded and low quality, and four drawn injuries, reported apart |

Rules for the sets: everything is made up, names included; no users' content, no real people, no
graphic or sexual pictures, no Quran text. A real title that was flagged wrongly goes, unchanged, only
into a private file outside the repository (`--private`), and here as an equivalent with another name.

Limits: drawings show how a scene is treated, not photographs, and nothing here measures how many
sexual pictures are caught. None of the four drawn injuries has ever been marked: the sets show that
ordinary pictures are left alone, and give no evidence that harmful ones are found. An item that got no answer is listed as such, never as "not flagged".

The real thing is run by the **Review eval** workflow (`.github/workflows/review-eval.yml`), by hand on
`main`: `probe` (one call), then `sets` and `timing`. Private titles come from the `qa` secret
`REVIEW_EVAL_PRIVATE_TITLES`; only their number and result are printed. On your own machine:

```bash
node eval/pictures.mjs <dir>/pictures
node eval/run.mjs --plan --out <dir> --pictures <dir>/pictures      # counts calls and cost, asks nothing
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
  node eval/run.mjs --live --max-calls N --max-usd X --out <dir> --pictures <dir>/pictures
node eval/report.mjs <dir>/results.json --misses
```

A live run costs money: get the plan's numbers approved first. It stops at either limit, never goes
over 3,500 calls and $1.00, and refuses to start in tests or in any other workflow.

`timing.mjs` measures how far the reported second is from the true one: a made-up talk of 64 minutes whose
sentences start at known times, and pictures that change at known times, through the transcoder's own
extraction and the check's own code. The voice is one synthetic English one: Arabic is not measured, nor is a real
speaker. The model starts the first word of a sentence in the pause before it, so that word counts as at most 0.8 s long
(`src/review/words.ts`).
