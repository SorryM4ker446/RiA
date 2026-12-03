CREATE TABLE "background_terminal_commands" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "grantRevision" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "result" JSONB,
    CONSTRAINT "background_terminal_commands_runId_fkey" FOREIGN KEY ("runId") REFERENCES "agent_runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "background_terminal_commands_runId_startedAt_idx" ON "background_terminal_commands"("runId", "startedAt");
