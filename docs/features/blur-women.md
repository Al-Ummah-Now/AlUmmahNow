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

Nothing checks a video or makes a blurred version yet, and no answer to a viewer reads any of this.

## The record

`womenBlur` on the stored video, next to `r2`:

- `of`: the clear rendition it belongs to. After a new file or a new encode it no longer counts.
- `veil`: the version with the whole picture blurred, there before the check ends.
- `result`: `women` or `none`; missing while the check runs, waits or has failed.
- `blurred`: the version with only the women blurred.

## Which version plays (`blurPlay`)

| The record says | Plays | Switch on the video |
|---|---|---|
| No woman found | The clear version | No |
| A woman found, blurred version ready | The blurred version | Yes |
| Check waiting, running or failed | The whole picture blurred | No |
| Nothing, damaged, or about another encode | Nothing | No |

A doubt always gives more blur, never the clear version.

Each version is a complete set of files in its own folder with a random name. A blurred playlist never
points into the clear files: their address would be readable in it before the viewer used the switch.
