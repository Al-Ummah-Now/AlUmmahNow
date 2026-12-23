-- The videos the automated check let through by itself (Videos in review, "Passed automatically"), what it did today and
-- when it last ran go by checked_at (docs/specs/VIDEO-REVIEW.md §6). Every upload adds a row, so without an index each of
-- them reads the whole table.
--
-- Expand-only.

CREATE INDEX IF NOT EXISTS idx_content_reviews_checked ON content_reviews(checked_at DESC) WHERE checked_at IS NOT NULL;
