-- An image check's result is saved here first and then sent to the videos API. When that never arrives, the post or
-- picture waits for a result that exists; the processor sends such results again every hour (docs/specs/VIDEO-REVIEW.md §8).
--
-- result_settled_at: the result was taken, or nothing waited for it any more.
-- result_attempts: hourly rounds that failed. The oldest of those that failed least go first.
--
-- Expand-only.

ALTER TABLE content_reviews ADD COLUMN result_settled_at TEXT;
ALTER TABLE content_reviews ADD COLUMN result_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_content_reviews_unsettled ON content_reviews(result_attempts, checked_at)
  WHERE result_settled_at IS NULL AND decided_at IS NULL AND checked_at IS NOT NULL AND status IN ('approved', 'in_review')
    AND subject_type IN ('post', 'avatar', 'banner', 'profile_picture', 'profile_banner', 'channel_design');
