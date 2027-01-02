/**
 * A chat response body followed by its joined text and reasoning. Provider
 * fragments and replay boundaries can split a phrase across several events.
 */
export async function wireText(response: Response) {
  const wire = await response.text();
  const joined: Record<string, string> = { "text-delta": "", "reasoning-delta": "" };
  for (const line of wire.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const event = JSON.parse(line.slice(6)) as { type?: string; delta?: unknown };
      if (event.type && event.type in joined && typeof event.delta === "string") joined[event.type] += event.delta;
    } catch { /* Not JSON: "[DONE]" and the like. */ }
  }
  return `${wire}\n${joined["reasoning-delta"]}\n${joined["text-delta"]}`;
}
