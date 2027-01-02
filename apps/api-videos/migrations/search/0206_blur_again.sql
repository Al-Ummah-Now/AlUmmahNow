-- "Try again" on a video whose check for women ran out of its time (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §The team's page):
-- the encode (video_blur.encode_job) it was last asked for, as it may be once for each. Expand-only: one new column.
ALTER TABLE video_blur ADD COLUMN again_job TEXT;
