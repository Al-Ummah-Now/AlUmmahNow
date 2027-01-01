# blur-check

The check for women, for blurring them (wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`; `docs/features/blur-women.md`).
QA only, deployed by hand. It checks the uploaded pictures that wait, and measures what the check of videos costs.

- `container/check.py`: the check. Its rules and limits are the ones that were counted in the wiki page.
  The large model's answer is used again for the same person for 1.2 seconds; the counts are in `docs/features/blur-women.md`.
- `container/picture.py`: the same for one uploaded picture, moving ones too, and the blurred copy of it.
- `container/export.py`: fetches the models at fixed versions while the image is built.
- `container/measure.py`: what the check costs on a machine, on three openly licensed clips.
- `encode.mjs`: what the version with only the women blurred costs to make, on the places `measure.py` found in them.
- `BLUR_YOUNG_GIRLS` in `wrangler.qa.jsonc` is the one setting for when a young girl is shown: `sure` (her face says she
  is under 10) or `cant_tell` (also when it can't be told, unless there is a clear sign of more than 10 years).
- `src/pictures.ts`: every ten minutes, if the switch is on there and 20 pictures wait or one waited an hour, it reserves
  from the spending limit, starts the container without internet, and checks them one by one until none waits, for eight
  minutes at most. After a picture without an answer the container is started anew. Runs that checked nothing make the next ones
  wait longer, up to a day. The files come from api-videos and the answers go back there (`/internal/blur-pictures`).
- `src/measure.ts`: every ten minutes it looks whether `BLUR_MEASURE_ID` was measured; if not, it reserves the
  most a try can cost from the feature's spending limit, runs the container, and stops it at that time at the latest.
  Two tries at most. The numbers are at `https://media.qa.alummahnow.net/priv/_blur-measure`.
- `.github/workflows/blur-check.yml`: builds the image, tests and measures it on GitHub's machine (free); by hand on
  main, with **deploy_qa**, it also puts it on QA.

`BLUR_MEASURE_ID` is empty since the measurement of 2027-01-01 (`docs/features/blur-women.md` §The spending limit), so none starts. A new value
measures once more; afterwards empty it again and deploy.
