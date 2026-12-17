/** Model exhaustion, a filter, and an unspecified stop leave completion unconfirmed. */
export function completedChatFinish(reason: unknown): boolean {
  return reason === "stop" || reason === "tool-calls";
}
