-- A picture that moves waits for a person once; the same file is not asked about again after they approved it
-- (docs/specs/VIDEO-REVIEW.md §8). The lookup is by the file's hash.
--
-- Expand-only.

CREATE INDEX IF NOT EXISTS idx_review_findings_animated ON content_review_findings(content_hash) WHERE category = 'animated';
