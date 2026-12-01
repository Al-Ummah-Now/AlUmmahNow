-- Refunds a billing.refund job has added to billing_payments.refunded_amount, one row per job
-- (lib/billing/store.ts markRefunded). A step that runs again after its write landed (a lost
-- acknowledgement, a re-queued delivery) finds its row and adds nothing a second time.
-- Expand-only: a new table.
CREATE TABLE IF NOT EXISTS billing_refunds_applied (
  job_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  amount INTEGER,
  token TEXT NOT NULL,
  applied_at TEXT NOT NULL
) WITHOUT ROWID;
