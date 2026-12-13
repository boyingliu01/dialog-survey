-- Issue #234: nothing recorded whether an outbound assistant message actually
-- reached the recipient, so `resendUnsentMessages` re-sent the last assistant
-- message to EVERY ACTIVE/PROCESSING interview on every restart. Measured on a
-- real upgrade (v1.11.21 -> v1.19.3): two interviewees were disturbed by one
-- deploy, and the same would happen on every container rebuild.
--
-- `messageId` could not answer the question: it holds the INBOUND dedup id and
-- is NULL for everything the bot sends. `Interview.sendStatus` records the
-- INVITATION, not the last reply. So the delivery outcome needs its own column,
-- written from the actual send result in `StreamMessageService.finishWithReply`.
--
-- Nullable and tri-state on purpose:
--   NULL  = unknown. Every pre-existing row, and every inbound message (which is
--           delivered by definition of having arrived). The resend treats NULL
--           as "worth checking", which is the conservative direction.
--   true  = DingTalk accepted it; never re-send.
--   false = the send failed; the resend exists precisely to recover these.
--
-- Code-walkthrough FC-01: the tri-state alone reintroduced #234 AT DEPLOY TIME.
-- Every pre-existing row would be NULL, `shouldResendOnStartup` treats NULL as
-- "worth re-sending", and the first restart after this migration would therefore
-- re-send the last assistant message for EVERY in-flight interview — exactly the
-- symptom the column was added to prevent, just triggered by the migration.
--
-- The backfill states the honest fact: before this column existed the product
-- had no way to record a delivery failure, so every message in the table was
-- written on the path that reported success. Marking historical rows TRUE is
-- therefore not an assumption about what happened — it is a statement that any
-- loss that DID occur was already unrecoverable before this change, and that the
-- resend must not be used as a one-shot repair for it. Rows written from now on
-- carry a real observed outcome.
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "delivered" BOOLEAN;

UPDATE "Message" SET "delivered" = TRUE WHERE "delivered" IS NULL;

-- The startup resend reads, per interview, the newest assistant message, so the
-- lookup is (interviewId, createdAt DESC).
CREATE INDEX IF NOT EXISTS "Message_interviewId_createdAt_idx" ON "Message"("interviewId", "createdAt");
