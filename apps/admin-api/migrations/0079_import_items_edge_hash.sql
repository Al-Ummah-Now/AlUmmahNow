-- Admin Tools import (wiki TOOLS-ADMIN): the SHA-256 of a file's first and last MiB, as the app sends it in the upload's
-- fingerprint, next to the SHA-256 of the whole file. With it an app can tell from 2 MiB of a file that the channel has it.
-- Null for files that were imported before. Expand-only: one nullable column.
ALTER TABLE import_items ADD COLUMN edge_hash TEXT;
