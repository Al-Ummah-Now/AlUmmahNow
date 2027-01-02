-- When in a video the woman is who is not blurred, as the one who reports it says (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md
-- §Corrections). Milliseconds from the start; missing for a picture, and where nobody said. Expand-only: one new column.
ALTER TABLE blur_requests ADD COLUMN at_ms INTEGER;

-- What a blurred version is made from, so that the same one is not paid for twice: the print of the places that `rev` is made from, and the
-- last version that was finished with the print of its own. Missing for one made before this. Expand-only: three new columns.
ALTER TABLE video_blur ADD COLUMN print TEXT;
ALTER TABLE video_blur ADD COLUMN made_rev TEXT;
ALTER TABLE video_blur ADD COLUMN made_print TEXT;
