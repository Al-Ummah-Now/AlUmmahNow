# Women blurred in videos

Women in videos are blurred for every viewer, and a switch on the video shows them for that video only.
Spec: wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`. The feature is behind the `blurWomen` switch
([feature switches](feature-switches.md)): **off everywhere**, and the admin API refuses to turn it on
while videos are not checked.

## What exists now

| Piece | Where |
|---|---|
| The record of a video's check and the rule for which version plays | `packages/shared-types/src/blur-women.ts` |
| The switch and the refusal to turn it on | `feature-registry.ts`, `apps/admin-api/src/lib/feature-preconditions.ts` |
| What the API gives out: one decision, `choosePlayback` | `apps/api-videos/src/lib/media/playback.ts`, `src/lib/blur-women.ts` |
| The clear version, after the viewer used the switch on the video | `POST /api/videos/:id/clear-playback` (`endpoints/video/videoPlayback.ts`) |

Nothing checks a video or makes a blurred version yet. While the switch is off every answer is the same
as before.

## The record

`womenBlur` on the stored video, next to `r2`:

- `of`: the clear rendition it belongs to. After a new file or a new encode its blurred versions go on
  playing until the new one has its own; its "no woman" no longer counts.
- `veil`: the version with the whole picture blurred, there before the check ends.
- `result`: `women` or `none`; missing while the check runs, waits or has failed.
- `blurred`: the version with only the women blurred.

## While the switch is on

- `GET /api/videos/:id`, playlists, the play queue, the player's fallback, other sites' player and the admin's
  player get only the blurred version, in `playUrl` and `sources`, so apps already installed are right too.
- `blur: { state }` says what is blurred: `women` (show the switch) or `all` (the whole picture, no switch).
  Missing: nothing is blurred.
- Only `POST /api/videos/:id/clear-playback` names the clear version. An app calls it when the viewer uses the
  switch, never ahead of time, and does not keep the answer: a replay starts blurred.
- Bunny holds no blurred version, so it is not offered for a video whose picture is blurred.
- The clear MP4 (downloads, X, other sites' preview) and the separate sound tracks in the clear folder are not
  given out either, until blurred twins exist.
- People who may edit the video still get its clear files in the editor (`?for=edit`).

A new answer that names a media file must go through `choosePlayback`, or ask `clearIsHidden` first.

**Still open, and why the switch is locked:** lists, search results, cover pictures and the video sitemap carry
addresses from the clear folder of a public video (`pub/<id>/<rev>/`), and its stream can be worked out from any
of them. They are closed when the clear version moves to the private folder. The order of the work is in the
spec, §12.

## Which version plays (`blurPlay`)

| The record says | Plays | Switch on the video |
|---|---|---|
| No woman found | The clear version | No |
| A woman found, blurred version ready | The blurred version | Yes |
| Check waiting, running or failed | The whole picture blurred | No |
| A blurred version of the encode before | That one | As before |
| Nothing, or damaged | Nothing | No |

A doubt always gives more blur, never the clear version.

Each version is a complete set of files in its own folder with a random name. A blurred playlist never
points into the clear files: their address would be readable in it before the viewer used the switch.
