// Stored in usage history and portable backups. Older internal calls keep their original source.
export const callSources = [
  "chat", "summary", "scheduled", "tool", "memory-extraction", "memory-topics",
  "agent", "embedding", "media", "unattributed",
] as const;
export type CallSource = typeof callSources[number];
