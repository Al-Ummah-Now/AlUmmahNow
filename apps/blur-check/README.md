# blur-check

The check of a video for women, for blurring them (wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`;
`docs/features/blur-women.md`). For now only its container image: nothing starts it, and it is deployed nowhere.

- `container/check.py`: the check. Its rules and limits are the ones that were counted in the wiki page.
- `container/export.py`: fetches the models at fixed versions while the image is built.
- `container/measure.py`: what the check costs on a machine.
- `.github/workflows/blur-check.yml`: builds the image, runs the tests in it and measures it on a few public clips.
