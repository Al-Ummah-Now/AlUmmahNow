-- When a report reached the team, which for one that was only counted at first is later than it was sent (wiki AUN-BLUR-WOMEN;
-- docs/features/blur-women.md §Corrections). Missing for one the team does not have, and in older rows. Expand-only: one new column.
ALTER TABLE blur_requests ADD COLUMN heard_at INTEGER;
