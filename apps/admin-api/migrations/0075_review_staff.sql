-- Who holds a review-only role (content or senior reviewer), for the Admin app alerts about the review queue: the role is
-- read again here before every send (processor review-alerts/people.ts). Written from the person's own token, like
-- admin_staff (lib/admin-staff.ts).
--
-- Kept apart from admin_staff on purpose: that list decides who can be assigned, approve, get admin mail and own a
-- reserved name, and a reviewer has none of that. No name or email here: nothing needs them.
--
-- A row is there while the last token carried the role, and gone once one does not, or the account is suspended or erased.
--
-- Expand-only.
CREATE TABLE review_staff (
  user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('content_reviewer', 'senior_reviewer')),
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
