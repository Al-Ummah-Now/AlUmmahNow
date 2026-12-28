-- The title a removed collaborator last saw (AUN-958), JSON {title, titleLocalized}, until its notice is
-- sent: a later title of the video is not theirs to read.
ALTER TABLE collaboration_events ADD COLUMN title TEXT;
