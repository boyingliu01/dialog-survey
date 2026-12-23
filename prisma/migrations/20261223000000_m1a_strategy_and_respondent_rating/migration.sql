-- M1a (#289, #288): additive migration only. New nullable columns and one
-- lookup index; existing 1.x columns and rows are untouched.
--
-- Response.strategy: 1-10 strategy chosen by the model for the answer; NULL for
-- legacy rows, fallback/unparseable turns and invalid/missing strategies
-- (enforced in application code, no DB CHECK).
ALTER TABLE "Response" ADD COLUMN "strategy" INTEGER;

-- Interview.respondentRating: respondent's 1-5 satisfaction rating collected
-- after completion; NULL when not rated (application-enforced range).
-- Interview.ratingPromptedAt: DB-only marker that the completion turn persisted
-- a closing message containing the rating invitation; NULL on older rows or
-- paths that never invited a rating.
ALTER TABLE "Interview" ADD COLUMN "respondentRating" INTEGER;
ALTER TABLE "Interview" ADD COLUMN "ratingPromptedAt" TIMESTAMP(3);

CREATE INDEX "Interview_userId_status_ratingPromptedAt_idx" ON "Interview"("userId", "status", "ratingPromptedAt");
