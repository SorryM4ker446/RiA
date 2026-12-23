-- AlterTable
ALTER TABLE "model_requests" ADD COLUMN "usageId" TEXT;

-- CreateTable
CREATE TABLE "turn_usage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "chatId" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" REAL NOT NULL DEFAULT 0,
    "outputTokens" REAL NOT NULL DEFAULT 0,
    "knownInput" INTEGER NOT NULL DEFAULT 0,
    "knownOutput" INTEGER NOT NULL DEFAULT 0,
    "providerUsd" REAL NOT NULL DEFAULT 0,
    "configuredUsd" REAL NOT NULL DEFAULT 0,
    "providerCalls" INTEGER NOT NULL DEFAULT 0,
    "configuredCalls" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "turn_usage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "chats" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "turn_usage_chatId_idx" ON "turn_usage"("chatId");

-- CreateIndex
CREATE INDEX "model_requests_usageId_status_idx" ON "model_requests"("usageId", "status");
