-- One interview row per (plan, user); planId is nullable so standalone interviews are unaffected.
-- Guard: fail with an actionable message instead of a cryptic index error when legacy duplicates exist.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Interview"
    WHERE "planId" IS NOT NULL
    GROUP BY "planId", "userId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate Interview rows for (planId, userId) exist; deduplicate before applying 20261223000000_interview_plan_user_unique';
  END IF;
END $$;

CREATE UNIQUE INDEX "Interview_planId_userId_key" ON "Interview"("planId", "userId");
