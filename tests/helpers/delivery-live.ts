import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { requestLog } from "./real-budget.ts";
import { meteredFetch } from "./real-transport.ts";

const { LOCAL_DATABASE_FILE: database, RIA_REQUEST_LIMIT_USD, APP_RUNTIME } = process.env;
if (!process.send || !database || !RIA_REQUEST_LIMIT_USD || APP_RUNTIME !== "desktop" ||
  process.env.RIA_HTTP_FIXTURE !== "0" || !process.env.RIA_DELIVERY_BASELINE) {
  throw new Error("Real delivery tasks require an isolated, budgeted desktop service");
}
const file = requestLog(database);
mkdirSync(dirname(file), { recursive: true });
const metered = meteredFetch(globalThis.fetch, database, file, Number(RIA_REQUEST_LIMIT_USD), {
  observeImage: call => process.send!(call),
});
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method.toUpperCase() === "POST" && url.origin === "https://openrouter.ai" && url.pathname === "/api/v1/chat/completions") {
    const body = JSON.parse(typeof init?.body === "string" ? init.body :
      await new Request(input instanceof Request ? input.clone() : input, init).text());
    if (body.model !== process.env.RIA_REAL_MODEL || body.modalities?.includes("image") || body.reasoning_effort != null || body.reasoning?.effort != null ||
        body.reasoning?.max_tokens != null || body.reasoning?.enabled === false) {
      throw new Error("Unexpected model or reasoning override");
    }
    // Transient observation only. Persist checks and usage, never full prompts.
    process.send!({ type: "provider-call", stream: body.stream === true, messages: body.messages, toolCount: body.tools?.length ?? 0 });
  }
  return metered(input, init);
};
await import(pathToFileURL(resolve(".desktop-runtime/server.js")).href);
