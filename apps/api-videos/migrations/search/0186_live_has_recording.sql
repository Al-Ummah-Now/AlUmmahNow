-- Whether an ended stream left a recording to watch (it went on air and its recording has an address): a channel's
-- Live tab lists, and counts, past streams by it. Filled from R2 by the stream index rebuild the hourly cron queues
-- once (LIVE_HYDRATED_KEY v2), and by every write of a stream's record.
ALTER TABLE live_stream_metadata ADD COLUMN has_recording INTEGER NOT NULL DEFAULT 0;
