-- Leave old claims unknown. Recovery uses the recorded run and schedule
-- together, including for workspaces with incomplete execution history.
ALTER TABLE "scheduled_jobs" ADD COLUMN "scheduleClaimed" BOOLEAN;
