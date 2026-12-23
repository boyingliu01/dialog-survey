-- One interview row per (plan, user); planId is nullable so standalone interviews are unaffected.
CREATE UNIQUE INDEX "Interview_planId_userId_key" ON "Interview"("planId", "userId");
