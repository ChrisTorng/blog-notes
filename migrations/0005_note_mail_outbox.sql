-- New queues start empty; do not scan or enqueue historical notes.
CREATE TABLE IF NOT EXISTS note_mail_outbox (
  note_id TEXT PRIMARY KEY NOT NULL,
  published_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN
    ('pending','queued','duplicate','ineligible','needs_review')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after_ms INTEGER NOT NULL,
  changed_at_ms INTEGER NOT NULL,
  lease_token TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_mail_due ON note_mail_outbox(run_after_ms,note_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS idx_note_mail_recent ON note_mail_outbox(changed_at_ms DESC,note_id);
