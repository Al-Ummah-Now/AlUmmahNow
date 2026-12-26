-- What people answer about the findings of a video review, and what a better check keeps (docs/specs/VIDEO-REVIEW.md §12).
--
-- content_review_answers: one row per answered finding, by what it is about and not by the finding's id, because a check
--   that runs again writes its findings anew. Never the text or the picture: `flag_key` is a hash.
--   answer: 'right' | 'wrong' | 'missed' (the check did not see something) | 'clean' (a sampled pass had nothing in it)
--   usable: 0 once the item is under a case. The triggers do that in the database, so it also holds while an older
--   version of a worker runs next to a newer one.
--
-- content_review_findings
--   quote:        the words the finding is about; `text` is the whole passage. Purged together with it
--   time_approx:  1 when the time is only near the words, 0 when it is theirs; NULL on older rows
--   content_hash: hash of the words or of the picture
--   decisive:     1 when it held the review, or would have; NULL on older rows
--   first_score:  what the first look gave, when a second one followed
--
-- content_reviews
--   thresholds:   the limits it was routed by (JSON)
--   frames_checked, frames_skipped: pictures looked at, and those with nothing on them
--   sample:       1 on a few of the videos that passed, for a person to look at as well
--
-- Expand-only.

CREATE TABLE IF NOT EXISTS content_review_answers (
    id TEXT PRIMARY KEY,
    review_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    owner_id TEXT,
    finding_id TEXT,
    source TEXT,
    category TEXT NOT NULL,
    flag_key TEXT NOT NULL,
    score REAL,
    model TEXT,
    prompt_version TEXT,
    at_ms INTEGER,
    end_ms INTEGER,
    answer TEXT NOT NULL,
    reason TEXT,
    usable INTEGER NOT NULL DEFAULT 1,
    answered_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_review_answers_flag ON content_review_answers(subject_type, subject_id, category, flag_key);
CREATE INDEX IF NOT EXISTS idx_review_answers_category ON content_review_answers(category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_review_answers_when ON content_review_answers(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_review_answers_review ON content_review_answers(review_id);
CREATE INDEX IF NOT EXISTS idx_review_answers_person ON content_review_answers(answered_by);
CREATE INDEX IF NOT EXISTS idx_review_answers_owner ON content_review_answers(owner_id) WHERE owner_id IS NOT NULL;

ALTER TABLE content_review_findings ADD COLUMN quote TEXT;
ALTER TABLE content_review_findings ADD COLUMN time_approx INTEGER;
ALTER TABLE content_review_findings ADD COLUMN content_hash TEXT;
ALTER TABLE content_review_findings ADD COLUMN decisive INTEGER;
ALTER TABLE content_review_findings ADD COLUMN first_score REAL;

ALTER TABLE content_reviews ADD COLUMN thresholds TEXT;
ALTER TABLE content_reviews ADD COLUMN frames_checked INTEGER;
ALTER TABLE content_reviews ADD COLUMN frames_skipped INTEGER;
ALTER TABLE content_reviews ADD COLUMN sample INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_content_reviews_sample ON content_reviews(checked_at DESC) WHERE sample = 1;

-- A review names an audio track as <video>:<track> and a post as <channel>/<post>
CREATE TRIGGER review_answers_case_added AFTER INSERT ON csam_cases WHEN NEW.item_id IS NOT NULL
BEGIN
  UPDATE content_review_answers SET usable = 0
    WHERE NEW.item_id IN (subject_id, substr(subject_id, 1, instr(subject_id || ':', ':') - 1), substr(subject_id, instr(subject_id, '/') + 1), owner_id);
END;

CREATE TRIGGER review_answers_case_item AFTER UPDATE OF item_id ON csam_cases WHEN NEW.item_id IS NOT NULL
BEGIN
  UPDATE content_review_answers SET usable = 0
    WHERE NEW.item_id IN (subject_id, substr(subject_id, 1, instr(subject_id || ':', ':') - 1), substr(subject_id, instr(subject_id, '/') + 1), owner_id);
END;

CREATE TRIGGER review_answers_under_case AFTER INSERT ON content_review_answers
BEGIN
  UPDATE content_review_answers SET usable = 0 WHERE id = NEW.id AND EXISTS (
    SELECT 1 FROM csam_cases c WHERE c.item_id IN (NEW.subject_id, substr(NEW.subject_id, 1, instr(NEW.subject_id || ':', ':') - 1), substr(NEW.subject_id, instr(NEW.subject_id, '/') + 1), NEW.owner_id)
  );
END;
