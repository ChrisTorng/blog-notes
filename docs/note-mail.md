# Notes publication mail handoff

Only an authenticated first transition to public creates an outbox row, in the same D1 batch as the publication. A previous permalink/GUID or an existing outbox row prevents another event. Edits, previews, drafts and local development never send. Existing notes are not backfilled.

The receiver is the private RPC entrypoint `blog-newsletter:NoteMailEntrypoint`. The sender supplies only the note ID and original publication timestamp. The receiver verifies published-only data from `GET /notes/api/<id>?mail=1` and owns permanent provider deduplication.

`NOTE_MAIL_ENABLED` defaults off. Production activation requires the verified receiver, the empty idempotent outbox migration, the RPC service binding, and a five-minute retry schedule. Do not apply deployments or migrations against production in tests. The Notes editor returns `newsletter: pending` on a new handoff and the existing authenticated admin namespace exposes `GET /notes/api/admin/newsletter-status` for a bounded receipt list. Queued means the receiver accepted the event, not recipient delivery. Ambiguous provider attempts are never resent automatically; inspect `needs_review`. The featured immediate handoff runs after save via `waitUntil`; the schedule exists only to recover interrupted or unavailable handoffs.
