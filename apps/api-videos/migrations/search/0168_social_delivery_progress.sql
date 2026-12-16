-- How far a social delivery that makes several posts got (a cards post as Telegram albums or as a thread of
-- replies): JSON {"parts":[{"id":…,"cid"?:…,"url"?:…}]}, saved after each post so a retry carries on after the
-- last one that went out instead of posting the first ones again. NULL until a first part is posted. Expand-only.
ALTER TABLE social_deliveries ADD COLUMN progress TEXT;
