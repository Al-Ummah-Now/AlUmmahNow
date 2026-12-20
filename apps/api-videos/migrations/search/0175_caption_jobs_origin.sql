-- Who started each caption job (shared-types CaptionJobOrigin): 'person' (Studio), 'auto' (the admin's
-- automatic captions) or 'import' (the admin importer's translations, TOOLS-ADMIN TA-7). The processor
-- lets a person's job spend the caption budget before automatic and imported ones and keeps a share
-- of the day's budget that they cannot use, so a bulk backlog never starves it (budget-order.ts).
-- Expand-only: a nullable column. Older rows stay NULL and are classified from what they recorded
-- (captionJobOriginSql); older code ignores the column.
ALTER TABLE caption_jobs ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin IN ('person', 'auto', 'import'));
