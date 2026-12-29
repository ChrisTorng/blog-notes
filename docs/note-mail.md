# Notes publication mail handoff

Production now uses the daily bookmark digest for new published notes. The immediate individual note mail path is disabled: both the Notes Worker `NOTE_MAIL_ENABLED=0` and newsletter receiver `AUTO_NOTE_MAIL=0` must remain off. Article mail is independent. Existing individual mail receipts are retained, not replayed.

The daily digest reads published notes from the public `GET /notes/api/?page=1` list (page through the relevant publication timestamps), joining `bookmark_id` with the public bookmark. Notes publishing still promotes their referenced bookmark to recommended. Use the note's original `published_at` to place a note in its daily window, including when its bookmark was already sent. Private notes must never appear.

## Legacy handoff retained for history

Only an authenticated first transition to public creates an outbox row, in the same D1 batch as the publication. A previous permalink/GUID or an existing outbox row prevents another event. Edits, previews, drafts and local development never send. Existing notes are not backfilled.

The receiver is the private RPC entrypoint `blog-newsletter:NoteMailEntrypoint`. The sender supplies only the note ID and original publication timestamp. The receiver verifies published-only data from `GET /notes/api/<id>?mail=1` and owns permanent provider deduplication.

`NOTE_MAIL_ENABLED` defaults off. The retired immediate-mail activation required the verified receiver, the empty idempotent outbox migration, the RPC service binding, and a five-minute retry schedule. Do not apply deployments or migrations against production in tests. The Notes editor returns `newsletter: pending` on a new handoff and the existing authenticated admin namespace exposes `GET /notes/api/admin/newsletter-status` for a bounded receipt list. Queued means the receiver accepted the event, not recipient delivery. Ambiguous provider attempts are never resent automatically; inspect `needs_review`. The featured immediate handoff runs after save via `waitUntil`; the schedule exists only to recover interrupted or unavailable handoffs.
