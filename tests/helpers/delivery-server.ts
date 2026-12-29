// Loaded after offline-http.ts in the isolated desktop test service. Only the
// current calibration turn is scripted. Catalog, summaries and other traffic
// still go through the network-disabled fixture.
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

if (!process.send || process.env.RIA_HTTP_FIXTURE !== "1" || process.env.APP_RUNTIME !== "desktop") {
  throw new Error("Requires the isolated offline desktop service");
}
export type ReplyAction = { name: string; input: Record<string, unknown> };
export type DeliveryScript = {
  grantId: string; stage: "initial" | "final"; prompt: string;
  responses?: (ReplyAction[] | string)[];
  registration?: { origin: string; branch: "normal" | "recovery" | "stop" };
};
const script = join(process.env.RIA_CACHE_DIRECTORY!, "calibration.json");
const offline = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!existsSync(script) || request.method !== "POST" || !request.url.endsWith("/chat/completions")) return offline(request);
  const body = await request.clone().json();
  const plan: DeliveryScript = JSON.parse(readFileSync(script, "utf8"));
  const messages: { role: string; content: unknown; tool_call_id?: string }[] = body.messages;
  const child = plan.registration && messages.some(message => message.role === "system" &&
    JSON.stringify(message.content).includes("You are a sub-agent of RiA"));
  if (!body.stream && !child) return offline(request);
  const latest = messages.map(message => message.role === "user" && JSON.stringify(message.content).includes(plan.prompt)).lastIndexOf(true);
  if (latest < 0 && !child) return offline(request);
  const key = child ? "delegated-" + randomUUID() + "-" : "delivery-" + plan.stage + "-";
  const steps = new Set(messages.slice(latest + 1).flatMap(message =>
    message.tool_call_id?.startsWith(key) ? [message.tool_call_id.split("-").at(-2)] : []));
  const index = steps.size;
  const response = plan.registration
    ? (await import("./registration-replies.ts")).registrationReply(messages, plan.grantId, plan.registration.origin, plan.stage, plan.registration.branch)
    : plan.responses?.[index];
  if (response === undefined) throw new Error("Unexpected calibration step");
  process.send!({ type: "provider-call", stream: body.stream, messages, toolCount: body.tools?.length ?? 0 });
  const calls = typeof response === "string" ? undefined : response.map(({ name, input }, i) => ({
    index: i, id: key + index + "-" + i, type: "function",
    function: { name, arguments: JSON.stringify(input) },
  }));
  const output = { role: "assistant", ...(calls ? { tool_calls: calls } : { content: response }) };
  // Avoid calibrating the context estimator on a fixed tiny token count when
  // the actual request includes the full tool catalog and long history.
  const tokens = Math.ceil(JSON.stringify(body).length / 3);
  const base = { id: key + index, model: body.model, usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 } };
  const choice = { index: 0, finish_reason: calls ? "tool_calls" : "stop" };
  if (!body.stream) return Response.json({ ...base, choices: [{ ...choice, message: output }] });
  const chunk = { ...base, choices: [{ ...choice, delta: output }] };
  return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
};
await import(pathToFileURL(resolve(".desktop-runtime/server.js")).href);
