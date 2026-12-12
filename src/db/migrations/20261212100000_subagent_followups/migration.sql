-- Old reports remain readable. Without an original scope they cannot be resumed.
ALTER TABLE "subagent_runs" ADD COLUMN "previousId" TEXT;
ALTER TABLE "subagent_runs" ADD COLUMN "scopeHash" TEXT;

-- A successful continuation advances the thread. A cancelled or interrupted
-- attempt can be retried explicitly from the last completed report.
CREATE UNIQUE INDEX "subagent_runs_active_previousId"
ON "subagent_runs"("previousId")
WHERE "previousId" IS NOT NULL AND "status" IN ('running', 'done');
