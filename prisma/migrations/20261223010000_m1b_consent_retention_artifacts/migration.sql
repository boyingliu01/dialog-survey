-- M1b (#291): additive migration only. New enum values, nullable columns and
-- the GeneratedArtifact registry table; existing rows/data are untouched.
ALTER TYPE "InterviewStatus" ADD VALUE 'AWAITING_CONSENT';
ALTER TYPE "InterviewStatus" ADD VALUE 'WITHDRAWN';

ALTER TABLE "Interview" ADD COLUMN "consentAt" TIMESTAMP(3);
ALTER TABLE "Interview" ADD COLUMN "consentVersion" TEXT;
ALTER TABLE "Interview" ADD COLUMN "withdrawnAt" TIMESTAMP(3);
ALTER TABLE "Interview" ADD COLUMN "withdrawalRequestedAt" TIMESTAMP(3);
ALTER TABLE "Interview" ADD COLUMN "consentSnapshot" JSONB;

CREATE TABLE "GeneratedArtifact" (
    "id" TEXT NOT NULL,
    "interviewId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GeneratedArtifact_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GeneratedArtifact_fileName_key" ON "GeneratedArtifact"("fileName");
CREATE INDEX "GeneratedArtifact_interviewId_idx" ON "GeneratedArtifact"("interviewId");
