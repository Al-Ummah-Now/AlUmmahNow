-- When in a video the woman is who is not blurred, as the one who reports it says (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md
-- §Corrections). Milliseconds from the start; missing for a picture, and where nobody said. Expand-only: one new column.
ALTER TABLE blur_requests ADD COLUMN at_ms INTEGER;
