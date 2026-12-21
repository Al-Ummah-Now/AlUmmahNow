-- RSS / blog import mode: 'summary_link' (summary excerpt + link card, default) or 'full_post' (full article post).
ALTER TABLE import_sources ADD COLUMN import_mode TEXT NOT NULL DEFAULT 'summary_link';
