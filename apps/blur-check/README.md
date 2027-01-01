# blur-check

The check of a video for women, for blurring them (wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`;
`docs/features/blur-women.md`). QA only, deployed by hand. For now it only measures its own cost.

- `container/check.py`: the check. Its rules and limits are the ones that were counted in the wiki page.
- `container/export.py`: fetches the models at fixed versions while the image is built.
- `container/measure.py`: what the check costs on a machine, on three openly licensed clips.
- `src/`: the Worker. Every ten minutes it looks whether `BLUR_MEASURE_ID` was measured; if not, it reserves the
  most a try can cost from the feature's spending limit, runs the container, and stops it at that time at the latest.
  Two tries at most. The numbers are at `https://media.qa.alummahnow.net/priv/_blur-measure`.
- `.github/workflows/blur-check.yml`: builds the image, tests and measures it on GitHub's machine (free); by hand on
  main, with **deploy_qa**, it also puts it on QA.

When a measurement is done, set `BLUR_MEASURE_ID` to `""` and deploy, and nothing starts any more.
