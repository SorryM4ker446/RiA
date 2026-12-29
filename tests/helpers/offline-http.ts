import { CONTINUE_INSTRUCTION } from "../../src/lib/models/response-finish.ts";
import { createHash } from "node:crypto";
import { fetch as undiciFetch, MockAgent, setGlobalDispatcher } from "undici";
import { registryFixtureEntries } from "./registry-fixture.ts";
import { marketSearchItem, marketSnapshot } from "./skill-marketplace-fixture.ts";

// Loaded only by the isolated test server, never by application code or builds.
// The desktop-scheduler harness runs the same isolated child with the desktop runtime.
if (!["test", "desktop"].includes(process.env.APP_RUNTIME ?? "") || !process.send) {
  throw new Error("Offline HTTP fixtures require an isolated test child process");
}
const agent = new MockAgent();
agent.disableNetConnect();
// A test may opt into exactly one isolated loopback extension fixture. All
// other external and loopback destinations remain blocked by the default guard.
if (process.env.RIA_EXTENSION_FIXTURE_ORIGIN) {
  const allowed = new URL(process.env.RIA_EXTENSION_FIXTURE_ORIGIN);
  if (allowed.protocol !== "http:" || allowed.hostname !== "127.0.0.1" || allowed.pathname !== "/" || !allowed.port) throw new Error("Invalid extension fixture origin");
  agent.enableNetConnect(host => host === allowed.host);
}
setGlobalDispatcher(agent);
// Use matching fetch/dispatcher versions and bridge native Request/Response.
// Node's bundled Undici need not share the installed package's global symbol.
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  const payload = ["GET", "HEAD"].includes(request.method) ? undefined : await request.text();
  if (process.env.RIA_HTTP_FIXTURE === "1" && request.url.endsWith("/chat/completions")
    && request.method === "POST" && (payload?.includes("OFFLINE_STREAM_GATE_") || payload?.includes("OFFLINE_SUMMARY_GATE_") || payload?.includes("OFFLINE_HOLD_AFTER_SAVE"))) {
    const body = JSON.parse(payload);
    const last = body.messages?.findLast((message: { role: string }) => message.role === "user");
    // Pause at the summary request or at the child's next request after a write.
    const afterSave = payload.includes("OFFLINE_HOLD_AFTER_SAVE") && body.messages.some(message =>
      message.role === "tool" && message.tool_call_id === "subagent-save-call");
    const held = !body.stream && (afterSave ? "afterSave" : /OFFLINE_SUMMARY_GATE_(\w+)/.exec(JSON.stringify(last))?.[1]);
    if (held) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => { cleanup(); reject(request.signal.reason); };
        const release = (message: unknown) => {
          if (message === "release:" + held) { cleanup(); resolve(); }
        };
        const cleanup = () => {
          process.off("message", release);
          request.signal.removeEventListener("abort", abort);
        };
        process.on("message", release);
        request.signal.addEventListener("abort", abort, { once: true });
        if (request.signal.aborted) return abort();
        process.send?.({ type: "provider-call", stream: false, messages: body.messages });
      });
      const content = afterSave ? "已保存差旅规程。" : "Saved earlier packing notes.";
      return Response.json({ id: held, model: body.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }
    const instruction = JSON.stringify(last ?? "");
    const awaitingTools = instruction.includes("OFFLINE_TERMINAL_COMMAND")
      && body.messages.filter(message => message.role === "tool").length < (instruction.includes("TERMINAL_TWICE") ? 2 : 1);
    const gate = body.stream && !awaitingTools && /OFFLINE_STREAM_GATE_(\w+)/.exec(instruction)?.[1];
    if (gate) {
      process.send?.({ type: "provider-call", stream: true, messages: body.messages, toolCount: body.tools?.length ?? 0 });
      const encoder = new TextEncoder();
      const chunk = (content: string, finish: boolean) => encoder.encode("data: " + JSON.stringify({
        model: body.model, id: gate, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish ? "stop" : null }],
      }) + "\n\n" + (finish ? "data: [DONE]\n\n" : ""));
      let cleanup: () => void;
      const stream = new ReadableStream({
        start(controller) {
          const abort = () => { cleanup(); controller.error(request.signal.reason); };
          const release = (message: unknown) => {
            if (message !== "release:" + gate) return;
            if (instruction.includes("OFFLINE_FATAL_STREAM")) {
              // Report the failure but keep the connection open until the application cancels it.
              controller.enqueue(encoder.encode('data: {"error":{"code":500,"message":"stream ended unexpectedly"}}\n\n'));
              return;
            }
            cleanup();
            controller.enqueue(chunk(gate + "End", true));
            controller.close();
          };
          cleanup = () => {
            process.off("message", release);
            request.signal.removeEventListener("abort", abort);
          };
          process.on("message", release);
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) return abort();
          controller.enqueue(chunk(gate + "Start ", false));
        },
        cancel() { cleanup(); },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
  }
  const response = await undiciFetch(request.url, {
    method: request.method, headers: Object.fromEntries(request.headers), signal: request.signal,
    body: payload,
    dispatcher: agent,
  });
  // Undici's ReadableStream type is distinct from the DOM one native Response
  // expects; the runtime object is a web stream either way.
  return new Response(response.body as unknown as BodyInit, { status: response.status, headers: Object.fromEntries(response.headers) });
};

if (process.env.RIA_HTTP_FIXTURE === "1") {
  const skills = agent.get("https://skills.sh");
  skills.intercept({ path: /^\/api\/(?:search|download)/, method: "GET" }).reply(options => {
    const url = new URL(options.path, "https://skills.sh");
    if (url.pathname === "/api/search") {
      const query = url.searchParams.get("q");
      return { statusCode: query === "unavailable" ? 503 : 200, data: JSON.stringify({ skills: query === "nothing" ? [] : [marketSearchItem] }) };
    }
    return { statusCode: 200, data: JSON.stringify(marketSnapshot()) };
  }).persist();
  const registry = agent.get("https://registry.modelcontextprotocol.io");
  const entries = registryFixtureEntries(process.env.RIA_EXTENSION_FIXTURE_ORIGIN || "https://service.example.invalid");
  registry.intercept({ path: /^\/v0\.1\/servers(?:\?|\/)/, method: "GET" }).reply(options => {
    const url = new URL(options.path, "https://registry.modelcontextprotocol.io");
    if (url.pathname === "/v0.1/servers") {
      const search = url.searchParams.get("search") || "";
      if (search === "unavailable") return { statusCode: 503, data: JSON.stringify({ error: "Synthetic registry outage" }) };
      const selected = entries.filter(entry => entry.server.name.includes(search));
      const offset = url.searchParams.get("cursor") === "fixture:20" ? 20 : 0;
      return { statusCode: 200, data: JSON.stringify({ servers: selected.slice(offset, offset + 20), metadata: { nextCursor: offset + 20 < selected.length ? "fixture:20" : null } }) };
    }
    const match = url.pathname.match(/^\/v0\.1\/servers\/([^/]+)\/versions\/([^/]+)$/);
    const entry = match && entries.find(item => item.server.name === decodeURIComponent(match[1]) && item.server.version === decodeURIComponent(match[2]));
    return { statusCode: entry ? 200 : 404, data: JSON.stringify(entry || { error: "Not found" }) };
  }).persist();
  const provider = agent.get("https://openrouter.ai");
  const catalogRow = (id, name, input, output, extra = {}) => ({
    id, name, description: `Offline fixture for ${id}`, context_length: Number(process.env.RIA_FIXTURE_CONTEXT_LENGTH ?? 200000),
    architecture: { input_modalities: input, output_modalities: output },
    supported_parameters: ["tools", ...(input.includes("image") ? ["image"] : [])],
    pricing: { prompt: "0.000001", completion: "0.000002" }, ...extra,
  });
  provider.intercept({ path: "/api/v1/models?output_modalities=text", method: "GET" }).reply(200, {
    data: [
      catalogRow("anthropic/claude-opus-4.6", "Claude Opus Offline", ["text", "image"], ["text"]),
      catalogRow("google/gemini-3-flash-preview", "Gemini Flash Offline", ["text", "image"], ["text"]),
      // A model whose catalog row offers no tool calling.
      catalogRow("offline/plain-text", "Plain Offline", ["text"], ["text"], { supported_parameters: [] }),
      // Two rows the normalizer must skip: one that repeats an id already
      // seen, one whose id is not a usable `author/name`. A live feed carries
      // these routinely, and they must not cost the page the rest of the
      // catalog — the page lists what parsed and notes what it dropped.
      catalogRow("google/gemini-3-flash-preview", "Gemini Flash Offline duplicate", ["text"], ["text"]),
      { id: "not-a-namespaced-id", name: "Broken Row" },
    ],
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/images/models", method: "GET" }).reply(200, {
    data: [catalogRow("google/gemini-3.1-flash-image-preview", "Gemini Image Offline", ["text", "image"], ["image"])],
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/images/models/google/gemini-3.1-flash-image-preview/endpoints", method: "GET" }).reply(200, {
    endpoints: [{ supported_parameters: { input_references: { min: 0, max: 1 } } }],
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/videos/models", method: "GET" }).reply(200, {
    data: [catalogRow("bytedance/seedance-2.0", "Seedance Offline", ["text"], ["video"], { supported_parameters: [], supported_frame_images: ["first_frame"], pricing_skus: { "per-video-second": "0.08" } })],
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/embeddings/models", method: "GET" }).reply(200, {
    data: [catalogRow("openai/text-embedding-3-small", "Embedding Offline", ["text"], ["embeddings"])],
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.model === "anthropic/claude-opus-4.6" && JSON.stringify(body.messages).includes("OFFLINE_PRIMARY_FAILURE");
  } }).reply(503, options => {
    const body = JSON.parse(String(options.body));
    process.send({ type: "provider-call", stream: body.stream === true, messages: body.messages, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 });
    return JSON.stringify({ error: { message: "Synthetic primary unavailable", code: 503 } });
  }, { headers: { "content-type": "application/json" } }).persist();
  // OFFLINE_PLAN_SLOW: as OFFLINE_PLAN, but the call after the first checklist takes a few seconds, so the checklist can be seen mid-turn.
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.stream === true && JSON.stringify(body.messages).includes("OFFLINE_PLAN_SLOW") && body.messages.filter((message: { role: string }) => message.role === "tool").length === 1;
  } }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    const base = { id: "offline-plan-slow", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
    const items = [{ content: "读取现有配置", status: "completed" }, { content: "修改主题颜色", status: "in_progress" }, { content: "运行测试", status: "pending" }];
    return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "plan-call-1", type: "function", function: { name: "updatePlan", arguments: JSON.stringify({ items }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
  }, { headers: { "content-type": "text/event-stream" } }).delay(4_000).persist();
  // The system prompt as text, whether sent as a string or as parts.
  const systemOf = (body: { messages?: { role: string; content: unknown }[] }) => (body.messages ?? []).filter(message => message.role === "system")
    .map(message => typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((part: { text?: string }) => part.text ?? "").join(" ") : "").join(" ");
  // Conversation titles, kept apart from the recorded provider calls. A conversation is named only when it
  // asks to be (OFFLINE_TITLE…), so every other test keeps the title made from its first message: none while
  // the user has only greeted, then the latest request's first words. OFFLINE_TITLE_FAIL answers with no JSON.
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.stream !== true && systemOf(body).startsWith("Write a concise, single-line title") && !JSON.stringify(body.messages).includes("OFFLINE_TITLE_SLOW");
  } }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    const prompt = JSON.stringify(body.messages);
    const requests = [...prompt.matchAll(/<message role=\\"user\\">([^<]*)<\/message>/g)].map(match => match[1].trim());
    const latest = [...requests].reverse().find(text => !/^(你好|hi|hello|hey)[!！。]?$/i.test(text)) ?? "";
    const content = prompt.includes("OFFLINE_TITLE_FAIL") ? "no title" : JSON.stringify({ title: prompt.includes("OFFLINE_TITLE") && latest ? `离线标题·${latest.replace(/OFFLINE_\w+\s*/g, "").slice(0, 8)}` : "" });
    return JSON.stringify({ id: "offline-title", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
  }).persist();
  // A title for a conversation that says OFFLINE_TITLE_SLOW takes a few seconds, so it can be renamed meanwhile.
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.stream !== true && systemOf(body).startsWith("Write a concise, single-line title") && JSON.stringify(body.messages).includes("OFFLINE_TITLE_SLOW");
  } }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    return JSON.stringify({ id: "offline-slow-title", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ title: "迟到的离线标题" }) }, finish_reason: "stop" }] });
  }).delay(3_000).persist();
  // A picture asked for by OFFLINE_DRAW_TEXT takes a moment to make, so its place in the answer can be seen while it is made.
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.stream !== true && body.modalities?.includes("image") && JSON.stringify(body.messages).includes("slow picture of a lighthouse");
  } }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    process.send({ type: "provider-call", stream: false, messages: body.messages, toolCount: 0 });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=";
    return JSON.stringify({ id: "offline-slow-image", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.0123 }, choices: [{ index: 0, message: { role: "assistant", content: "", images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }, finish_reason: "stop" }] });
  }).delay(2_500).persist();
  // OFFLINE_SLOW_PROVIDER: the provider takes a few seconds to answer, so the call stays in flight and holds its place meanwhile.
  provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: raw => {
    const body = JSON.parse(String(raw));
    return body.stream === true && JSON.stringify(body.messages).includes("OFFLINE_SLOW_PROVIDER");
  } }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    process.send({ type: "provider-call", stream: true, messages: body.messages, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 });
    const base = { id: "offline-slow-completion", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
    return [
      { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "离线回答：慢" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  }, { headers: { "content-type": "text/event-stream" } }).delay(6_000).persist();
  for (const stream of [false, true]) {
    provider.intercept({ path: "/api/v1/chat/completions", method: "POST", body: (body) => (JSON.parse(String(body)).stream === true) === stream }).reply(200, (options) => {
      const payload = String(options.body);
      const body = JSON.parse(payload);
      const offeredShell = payload.includes("TERMINAL_SHELL_PROBE")
        ? body.tools?.find(tool => tool.function?.name === "runTerminalCommand")?.function?.description
          ?.match(/\b(?:Windows )?PowerShell \d+(?:\.\d+){2,3}\b/)?.[0]
        : undefined;
      // Record synthetic prompts over IPC, never headers, credentials or disk logs.
      process.send({ type: "provider-call", stream: body.stream === true, messages: body.messages, offeredShell, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 });
      if (body.tools?.some(tool => tool.type === "openrouter:web_search")) {
        return JSON.stringify({ id: "offline-gateway-search", choices: [{ message: { role: "assistant", content: "官方发布说明中的更新。", annotations: [{ type: "url_citation", url_citation: { title: "Offline official release", url: "https://example.invalid/official-release", content: "Official search evidence from the gateway." } }] }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8, cost: 0.002, server_tool_use: { web_search_requests: 1 } } });
      }
      const latest = body.messages.findLast((message) => message.role === "user");
      const latestTexts = typeof latest?.content === "string" ? [latest.content]
        : (latest?.content ?? []).filter((part) => part.type === "text").map((part) => part.text);
      // The request's context block travels ahead of the user's own text.
      const requestContext = latestTexts.filter(text => text.startsWith("[Context for this request")).join("\n");
      const prompt = latestTexts.filter(text => !text.startsWith("[Context for this request")).join("\n");
      const outputLimited = prompt === "OFFLINE_OUTPUT_LIMIT"
        || (prompt === CONTINUE_INSTRUCTION && JSON.stringify(body.messages).includes("OFFLINE_OUTPUT_LIMIT"));
      let content = outputLimited && prompt === CONTINUE_INSTRUCTION ? "（续写片段）" : `离线回答：${prompt}`;
      // Keep the answer independent of the input when a later turn must recover the original evidence.
      if (body.stream && prompt.includes("OFFLINE_ACKNOWLEDGE")) content = "离线回答：已收到。";
      if (body.stream && prompt === "OFFLINE_READ_MEMORY") {
        const document = requestContext.match(/\[MEMORY\.md revision \d+:[^\n]*\n([\s\S]*?)\n\[End of MEMORY\.md\]/)?.[1];
        content = document?.split("\n").find(line => line.startsWith("- "))?.slice(2) ?? "No memory in the request";
      }
      const fileEditRequest = prompt === "请整理个人资料卡片：统一配色，新增资料卡组件和使用说明，并移除旧草稿。";
      const toolEditRequest = prompt === "用文件工具整理个人资料卡片，并通过终端移除旧草稿。";
      if (fileEditRequest || toolEditRequest) content = "已完成个人资料卡片的整理。\n\n- 统一了界面配色与间距。\n- 新增资料卡组件和使用说明。\n- 清理了不再使用的旧草稿。\n\n下方是本轮文件变更，点击文件即可继续检查。";
      // Controlled grounded response for the real streaming/citation workflow.
      // It exercises evidence transport, never measures a live model's reasoning.
      if (prompt.includes("QUERY=出门办事的钱怎样领回来") && body.messages.some(message => message.role === "tool")) {
        const results = body.messages.filter(message => message.role === "tool").flatMap(message => JSON.parse(typeof message.content === "string" ? message.content : JSON.stringify(message.content)).results ?? []);
        // Document results carry their text in the reference only.
        const text = (result: { snippet?: string; reference?: { snippet: string } }) => result.reference?.snippet ?? result.snippet ?? "";
        const main = results.find(result => text(result).includes("十个工作日"));
        const exception = results.find(result => text(result).includes("书面说明"));
        if (main && exception) content = `保留税务票据，在回程后的十个工作日内提交费用核销申请。[差旅规程](${main.url})\n\n逾期需要主管提供书面说明。[例外条款](${exception.url})`;
      }
      if (prompt === "出门办事的钱怎样领回来") {
        const system = body.messages.filter(message => message.role === "system").map(message => typeof message.content === "string"
          ? message.content : message.content.filter(part => part.type === "text").map(part => part.text).join("\n")).join("\n");
        const line = `${system}\n${requestContext}`.split("\n").find(value => value.startsWith('[{"reference":'));
        const evidence = line ? JSON.parse(line) : [];
        const main = evidence.find(source => source.excerpt.includes("十个工作日"));
        const exception = evidence.find(source => source.excerpt.includes("书面说明"));
        content = main && exception
          ? `保留税务票据，在回程后的十个工作日内提交费用核销申请。[差旅规程](${main.url})\n\n逾期需要主管提供书面说明。[例外条款](${exception.url})`
          : "现有知识库证据不足，无法确认申领规则。";
      }
      const systemText = body.messages.filter(message => message.role === "system").map(message => typeof message.content === "string" ? message.content
        : message.content.filter(part => part.type === "text").map(part => part.text).join("\n")).join("\n");
      if (prompt === "木星表面温度" && systemText.startsWith("Answer using the provided knowledge evidence.")) content = "知识库没有该信息，现有证据不足，无法确定木星表面温度。";
      if (!body.stream && prompt.includes("OFFLINE_SHORT_HANDOFF")) content = "Saved earlier packing notes.";
      if (!body.stream && systemText.startsWith("Write a handoff") && prompt.includes("OFFLINE_TRAVEL_HANDOFF")) {
        content = prompt.includes("OFFLINE_TRAVEL_HANDOFF_EMPTY") ? "" : "差旅资料只使用已确认的报销期限。";
      }
      if (!body.stream && systemText.startsWith("Choose the number of web search results")) content = JSON.stringify({ maxResults: 14 });
      if (!body.stream && systemText.startsWith("You keep MEMORY.md") && prompt.includes("OFFLINE_MEMORY_NOTE")) {
        content = JSON.stringify({ changes: [{ op: "add", section: "feedback", text: "偏好用表格比较方案。" }] });
      }
      if (!body.stream && systemText.startsWith("You sort a person's memory notes") && prompt.includes("偏好用表格比较方案。")) {
        content = JSON.stringify({ topics: [{ title: "表达偏好", summary: "方案比较用表格呈现。", lines: [1] }] });
      }
      // A task sub-agent (OFFLINE_SUBAGENT): it tries to save one knowledge entry, then reports.
      if (!body.stream && systemText.startsWith("You are a sub-agent of RiA")) {
        if (prompt.includes("核实之前的保存结果")) {
          const previous = JSON.stringify(body.messages);
          if (!previous.includes("查看差旅资料，并把报销期限") || !previous.includes("需要你批准，没有执行")) throw new Error("Missing previous brief or report");
          if (body.tools?.some(tool => ["saveKnowledgeEntry", "editProjectFile", "runTerminalCommand", "stopTerminalCommand"].includes(tool.function?.name ?? ""))) {
            throw new Error("A follow-up without explicit access inherited write tools");
          }
          return JSON.stringify({ id: "offline-completion", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, choices: [{ index: 0, message: { role: "assistant", content: "上次没有保存差旅规程。" }, finish_reason: "stop" }] });
        }
        if (!body.messages.some(message => message.role === "tool")) {
          if (!body.tools?.some(tool => tool.function?.name === "saveKnowledgeEntry")) throw new Error("saveKnowledgeEntry was not offered to the sub-agent");
          if (body.tools?.some(tool => ["askUser", "runSubagent", "createTask"].includes(tool.function?.name ?? ""))) throw new Error("A sub-agent was offered a tool it must not have");
          const call = { id: "subagent-save-call", type: "function", function: { name: "saveKnowledgeEntry", arguments: JSON.stringify({ key: "差旅规程", value: "回程后十个工作日内提交费用核销申请。" }) } };
          return JSON.stringify({ id: "offline-completion", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] });
        }
        content = "已查看差旅资料。保存“差旅规程”这条知识条目需要你批准，没有执行。";
        if (JSON.stringify(body.messages).includes("附上长报告")) content += "资料明细。".repeat(3000) + "核验结束。";
      }
      if (!body.stream && systemText.startsWith("You assess knowledge-grounded answers.")) {
        const evaluation = JSON.parse(prompt);
        // This is a deterministic UI fixture, not a semantic-quality oracle.
        content = JSON.stringify({ checks: evaluation.criteria.map(criterion => ({
          id: criterion.id, verdict: !evaluation.answerable && criterion.id !== "answerability" ? "not-applicable" : "pass",
          reason: "离线界面测试评审结果，不代表真实模型质量。", answerQuote: evaluation.answer.slice(0, 100),
          evidence: evaluation.sources.length ? [{ chunkId: evaluation.sources[0].chunkId, quote: evaluation.sources[0].excerpt.slice(0, 100) }] : [],
        })) });
        if (evaluation.criteria.some(criterion => criterion.statement === "OFFLINE_REVIEW_INVALID_JSON")) content = "Synthetic malformed judge response";
      }
      // The reviewer of a picture (OFFLINE_DRAW): it lets the picture run when the user asked for one in words, never on the marker alone.
      if (!body.stream && systemText.startsWith("You review actions") && prompt.includes("OFFLINE_DRAW")) {
        const asked = /画/.test(prompt.replace(/OFFLINE_DRAW\w*/g, ""));
        content = JSON.stringify({ verdicts: [{ id: 1, decision: asked ? "allow" : "ask", reason: asked ? "用户要求画图。" : "用户没有要求画图。" }] });
      }
      if (!body.stream && systemText.startsWith("You review actions") && prompt.includes("OFFLINE_ORGANIZE_LOCAL_FILE")) {
        const action = JSON.parse(JSON.parse(prompt).actions[0].action);
        const allow = action.kind === "organize" && action.operation === "copy" && !!action.path && !!action.destination;
        content = JSON.stringify({ verdicts: [{ id: 1, decision: allow ? "allow" : "ask", reason: allow ? "复制路径已明确。" : "请确认删除指定文件。" }] });
      }
      const base = { id: "offline-completion", model: body.model, usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
      if (body.modalities?.includes("image")) {
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=";
        let image = png;
        if (prompt.includes("OFFLINE_LARGE_IMAGE")) {
          const bytes = Buffer.alloc(8 * 1024 * 1024 + 1);
          Buffer.from(png, "base64").copy(bytes);
          image = bytes.toString("base64");
        }
        return JSON.stringify({ ...base, usage: { ...base.usage, cost: 0.0123 }, choices: [{ index: 0, message: { role: "assistant", content: "", images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }] }, finish_reason: "stop" }] });
      }
      if (body.stream) {
        const sinceRequest = body.messages.slice(body.messages.findLastIndex(message => message.role === "user") + 1);
        if (prompt.includes("OFFLINE_MEMORY_NOTE") && !sinceRequest.some(message => message.role === "tool")) {
          if (!body.tools?.some(tool => tool.function?.name === "extractMemory")) throw new Error("Memory extraction was unavailable");
          const call = { index: 0, id: "memory-call", type: "function", function: { name: "extractMemory", arguments: JSON.stringify({ userAsked: true, worthKeeping: "比较方案时用表格。" }) } };
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        // A progress reminder can become the latest user message after a tool result.
        const emptySearches = body.messages.filter(message => message.role === "tool" && message.tool_call_id?.startsWith("empty-search-")).length;
        if (prompt.includes("OFFLINE_EMPTY_SEARCHES") || emptySearches) {
          const query = ["差旅报销期限", "出差报账时限", "费用核销截止日期"][emptySearches];
          if (query) {
            const call = { index: 0, id: `empty-search-${emptySearches}`, type: "function", function: { name: "searchKnowledge", arguments: JSON.stringify({ query }) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = "知识库里没有找到报销期限，请提供差旅规程。";
        }
        if (prompt.includes("OFFLINE_WORKSPACE_FORMATS")) {
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool");
          const args = [
            { path: "signal.svg", svgView: "image" },
            { path: "report.csv", table: { startRow: 2, startColumn: 2, rowCount: 1, columnCount: 1 } },
            { path: "stock.pdf", pdfView: "image", startPage: 2 },
            { path: "stock.pdf", pdfView: "ocr", startPage: 2 },
          ][results.length];
          if (args) {
            const call = { index: 0, id: `format-${results.length}`, type: "function", function: { name: "readProjectFile", arguments: JSON.stringify({ grantId, ...args }) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          const table = JSON.parse(results[1].content);
          const image = JSON.stringify(results[2].content);
          const ocr = JSON.parse(results[3].content);
          content = JSON.stringify(results[0].content).includes("data:image/png;base64,") && table.cells?.[0]?.address === "B2" && table.cells[0].value === "区域, A" &&
            image.includes("data:image/png;base64,") && /pageNumber[^\d]{1,6}2/.test(image) && ocr.extraction === "ocr" && ocr.excerpts?.[0]?.page === 2 &&
            /COUNT\s+742/i.test(ocr.excerpts[0].text) ? "已核对图像、表格 B2 和 PDF 第 2 页。" : "文件内容仍需核对。";
        }
        if (prompt.includes("OFFLINE_WORKSPACE_IMAGE") && !sinceRequest.some(message => message.role === "tool")) {
          const name = "readProjectFile";
          if (!body.tools?.some(tool => tool.function?.name === name) || body.tools?.some(tool => tool.function?.name === "runTerminalCommand")) {
            throw new Error("The fixture expects workspace reading without a terminal tool");
          }
          const grantId = /GRANT_ID=([a-zA-Z0-9_-]+)/.exec(prompt)?.[1];
          const call = { index: 0, id: "read-workspace-image", type: "function", function: { name, arguments: JSON.stringify({ path: "截图.webp", grantId }) } };
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_WORKSPACE_IMAGE")) content = "已查看工作区截图。";
        if (prompt.includes("OFFLINE_WORKSPACE_REFERENCE")) content = "已核对选择的工作区引用。";
        const localFile = /^请(?:查看|读取)本地文件「(.+)」。/.exec(prompt)?.[1];
        if (localFile) {
          const read = sinceRequest.find(message => message.role === "tool");
          if (!read) {
            const name = "readExternalProjectFile";
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
            const call = { index: 0, id: "read-local-contents", type: "function", function: { name, arguments: JSON.stringify({ path: localFile, reason: "核对本地样例文件的内容" }) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          const result = JSON.stringify(read.content);
          content = /data:image\/(png|jpeg)/.test(result) ? "已查看图片。" : result.includes("ORCHID-7824") ? "第 1 页写的是 ORCHID-7824。"
            : result.includes("CEDAR-2241") ? "文档写的是 CEDAR-2241。" : "未获得文件内容。";
        }
        const naturalExternal = prompt === "把桌面上的会议纪要中的 external before 改成 external after";
        const pickedFile = /^把这个文件中的 external before 改成 external after\n(.+)$/.exec(prompt)?.[1];
        if (prompt.includes("OFFLINE_EXTERNAL_EDIT") || naturalExternal || pickedFile) {
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const ambiguous = naturalExternal && results[0]?.status === "ambiguous";
          const choice = ambiguous ? Number(/候选 (\d+)/.exec(results[1]?.answers?.[0]?.selected?.[0] ?? "")?.[1]) - 1 : 0;
          const target = naturalExternal ? results[0]?.candidates?.[choice]?.path : pickedFile ?? /EXTERNAL_PATH=(.+)/.exec(prompt)?.[1]?.trim();
          const offset = naturalExternal ? ambiguous ? 2 : 1 : 0;
          const read = results[offset];
          const clarifying = ambiguous && results.length === 1;
          if (!results.length || clarifying || (results.length === offset && target) || (results.length === offset + 1 && read?.readCallId)) {
            const locating = naturalExternal && !results.length;
            const name = locating ? "findExternalProjectFiles" : clarifying ? "askUser" : read ? "editExternalProjectFile" : "readExternalProjectFile";
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
            const args = locating ? { name: "会议纪要", location: "desktop" } : clarifying ? { questions: [{ question: "你想改哪一份会议纪要？", options: results[0].candidates.map((item: { path: string }, index: number) => ({ label: `候选 ${index + 1}`, description: item.path.length > 200 ? "…" + item.path.slice(-199) : item.path })) }] }
              : { path: target, reason: "更新请求指定的文件", ...(read ? {
              expectedHash: read.hash, readRunId: read.readRunId, readCallId: read.readCallId,
              edits: [{ oldText: "external before", newText: "external after" }],
            } : {}) };
            const call = { index: 0, id: `external-file-${results.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = results.at(-1)?.fileChanges ? "External file updated." : "External file was not updated.";
        }
        const subprojectRequest = body.messages.findLastIndex(message => message.role === "user" && JSON.stringify(message.content).includes("OFFLINE_VERIFY_SUBPROJECT"));
        if (subprojectRequest !== -1) {
          const grantId = /GRANT_ID=([\w-]+)/.exec(JSON.stringify(body.messages[subprojectRequest].content))?.[1];
          const directory = "packages/app one";
          const results = body.messages.slice(subprojectRequest + 1).filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const instructionsVersion = results[0]?.instructions?.instructionsVersion;
          const hits: { path: string; hash: string }[] = results[1]?.matches ?? [];
          const node = `'${process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
          const marker = "APP-ONE-CONFIG";
          const evidence = results[4]?.outputEvidence;
          const steps = [
            { name: "listProjectDirectory", input: { grantId, directory } },
            { name: "searchProjectFiles", input: { grantId, directory, literal: "before", namePattern: "*.txt" } },
            { name: "editProjectFiles", input: { grantId, changes: hits.map(hit => ({ path: hit.path, expectedHash: hit.hash, instructionsVersion,
              edits: [{ oldText: "before", newText: "after" }] })) } },
            { name: "runTerminalCommand", input: { grantId, cwd: directory, instructionsVersion, runInBackground: true,
              command: `${process.platform === "win32" ? "& " : ""}${node} --test ./verify.cjs` } },
            { name: "checkTerminalCommand", input: { id: results[3]?.id, waitSeconds: 15, waitForOutput: { text: marker, stream: "stdout" } } },
            { name: "readTerminalLog", input: { logId: evidence?.logId, stream: evidence?.stream, startLine: evidence?.line, startColumn: evidence?.column, lineCount: 1 } },
            { name: "checkTerminalCommand", input: { id: results[3]?.id, waitSeconds: 15 } },
            { name: "readProjectDiff", input: { grantId, scope: "run", runId: results[2]?.runId } },
          ];
          const step = steps[results.length];
          if (step) {
            if (!body.tools?.some(tool => tool.function?.name === step.name)) throw new Error(`${step.name} was not offered to the fixture model`);
            const call = { index: 0, id: `subproject-${results.length}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = instructionsVersion && hits.length === 2 && results[2]?.status === "done" && evidence?.outcome === "matched"
            && results[5]?.lines?.[0]?.line === evidence.line && results[5].lines[0].text.includes(marker)
            && results[6]?.exitCode === 0 && results[7]?.files?.length === 2
            ? "已验证 app one 的两个文件、定向测试和本次差异。" : "子项目验证仍需核对。";
        }
        if (prompt.includes("OFFLINE_REVIEW_WORKSPACE_WRITES")) {
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const managed = prompt.includes("MANAGED_FORMAT_PATCH");
          const paths = managed ? ["source.ts", "test.txt"] : ["source.txt", "test.txt"];
          const steps = [
            { name: "editProjectFiles", input: { grantId, changes: managed ? [
              { path: paths[0], expectedHash: createHash("sha256").update("const sum=1;\n").digest("hex").slice(0, 16), format: "typescript" },
              { path: paths[1], expectedHash: createHash("sha256").update("left=1\nright=1\n").digest("hex").slice(0, 16),
                edits: [{ contextBefore: "right=", oldText: "1", newText: "2" }] },
            ] : paths.map(path => ({
              path, expectedHash: createHash("sha256").update("before\n").digest("hex").slice(0, 16),
              edits: [{ oldText: "before", newText: "after" }],
            })) } },
            { name: "readProjectDiff", input: { grantId, scope: "run", path: paths[0] } },
          ];
          const step = steps[results.length];
          if (step) {
            if (!body.tools?.some(tool => tool.function?.name === step.name)) throw new Error(`${step.name} was not offered to the fixture model`);
            const call = { index: 0, id: `workspace-write-${results.length}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = results[0]?.status === "done" && results[1]?.files?.[0]?.current ? "已核对两个文件的写入。" : "文件写入仍需核对。";
        }
        if (prompt.includes("OFFLINE_WORKSPACE_DIFF_STATUS")) {
          const result = sinceRequest.find(message => message.role === "tool");
          if (!result) {
            const name = "readProjectDiff";
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
            const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
            const call = { index: 0, id: "workspace-diff-status", type: "function", function: { name, arguments: JSON.stringify({ grantId, scope: "workspace" }) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = "已审阅工作区。";
        }
        if (prompt.startsWith("OFFLINE_ORGANIZE_LOCAL_FILE\n")) {
          const result = sinceRequest.find(message => message.role === "tool");
          if (!result) {
            const name = "organizeExternalProjectFile";
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
            const args = { ...JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)), reason: "按要求整理指定文件" };
            const call = { index: 0, id: "organize-local", type: "function", function: { name, arguments: JSON.stringify(args) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = /^\s*\{/.test(result.content) && JSON.parse(result.content)?.status === "done" ? "已整理指定文件。" : "未完成文件整理。";
        }
        if (prompt.includes("OFFLINE_ORGANIZE_WORKSPACE_FILE")) {
          const result = sinceRequest.find(message => message.role === "tool");
          if (!result) {
            const name = "organizeProjectFile";
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
            const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
            const args = prompt.includes("MOVE_TREE") ? {
              grantId, operation: "move", path: "docs", destination: "archive", recursive: true,
              additional: [{ operation: "copy", path: "new.txt", destination: "existing.txt", overwrite: true }],
            } : { grantId, operation: "rename", path: "source.txt", destination: "renamed.txt" };
            const call = { index: 0, id: "workspace-rename", type: "function", function: { name, arguments: JSON.stringify(args) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = JSON.parse(result.content)?.status === "done"
            ? prompt.includes("MOVE_TREE") ? "已移动文档并更新文件。" : "已完成改名。" : "需检查文件整理结果。";
        }
        if (prompt.includes("OFFLINE_TYPESCRIPT_NAVIGATION")) {
          const name = "navigateProjectCode";
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const step = [
            { operation: "definition", path: "app.ts", line: 2, column: 26 },
            { operation: "references", path: "lib/price.ts", line: 1, column: 14 },
            { operation: "diagnostics", path: "app.ts", expectedHash: results[0]?.hash },
          ][results.length];
          if (step) {
            if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error("Workspace code navigation is missing");
            const call = { index: 0, id: `navigate-${results.length}`, type: "function", function: { name,
              arguments: JSON.stringify({ grantId, ...step }) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          const [definition, references, diagnostics] = results;
          if (definition.items?.[0]?.path !== "lib/price.ts" || definition.items.length !== 1 ||
            !references.items?.some((item: { path: string; line: number }) => item.path === "app.ts" && item.line === 2) ||
            diagnostics.items?.[0]?.code !== 2322 || diagnostics.items.length !== 1 ||
            results.some(result => result.partial || result.version !== definition.version)) {
            throw new Error("Wrong TypeScript navigation evidence: " + JSON.stringify(results));
          }
          content = "价格定义在 lib/price.ts，app.ts 第 2 行存在 TS2322。";
        }
        if (prompt.includes("OFFLINE_WORKSPACE_QUEUE")) {
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const expectedHash = /EXPECTED_HASH=([0-9a-f]{16})/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool");
          if (!results.length || (expectedHash && results.length === 1)) {
            const input = { grantId, path: expectedHash ? "./queue.json" : "queue.json", expectedHash: results.length ? undefined : expectedHash };
            const id = !expectedHash ? "queue-initial" : results.length ? "queue-fresh" : "queue-checked";
            const call = { index: 0, id, type: "function", function: { name: "readProjectFile", arguments: JSON.stringify(input) } };
            const delta = { role: "assistant", tool_calls: [call] };
            return "data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n";
          }
          content = "队列内容为 " + JSON.parse(results.at(-1).content).lines[0].text;
        }
        if (prompt.includes("OFFLINE_PROJECT_BROWSE")) {
          if (body.tools?.some(tool => tool.function?.name === "runTerminalCommand")) throw new Error("The workspace file template offered a terminal command");
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const hits = [results[1], results[2]].flatMap(result => result?.matches ?? []);
          if (results.length === 3 && (results[2]?.nextCursor !== null ||
              hits.map(item => item.path).sort().join(",") !== "README.md,docs/README.md")) {
            throw new Error("Workspace search did not return the two unarchived files across pages");
          }
          const hit = hits.find(item => item.path === "README.md");
          const steps = [
            { name: "listProjectDirectory", input: { grantId } },
            { name: "searchProjectFiles", input: { grantId, namePattern: results[0]?.entries?.find((item: { name: string }) => item.name === "README.md")?.name,
              includeGlob: "**/*.md", excludeGlob: "archive/**", literal: "^# +旧标题$", regex: true, limit: 1 } },
            { name: "searchProjectFiles", input: { grantId, cursor: results[1]?.nextCursor, limit: 1 } },
            { name: "readProjectFile", input: { grantId, path: hit?.path, startLine: hit?.line, startColumn: hit?.column, expectedHash: hit?.hash } },
            { name: "editProjectFile", input: { grantId, path: hit?.path, expectedHash: results[3]?.hash, edits: [{ oldText: results[3]?.lines?.[0]?.text, newText: "# 新标题" }] } },
          ];
          const step = steps[results.length];
          if (step) {
            if (!body.tools?.some(tool => tool.function?.name === step.name)) throw new Error(`${step.name} was not offered to the fixture model`);
            const call = { index: 0, id: `project-browse-${results.length}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = "已更新工作区文件。";
        }
        // Read README.md, then propose an exact edit bound to the hash that read returned.
        const editResults = body.messages.filter(message => message.role === "tool");
        if (prompt.includes("OFFLINE_PROJECT_EDIT") && editResults.length < 2) {
          const grantId = /GRANT_ID=([a-zA-Z0-9_-]+)/.exec(prompt)?.[1];
          const name = editResults.length ? "editProjectFile" : "readProjectFile";
          if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error(`${name} was not offered to the fixture model`);
          const hash = /\\?"hash\\?":\\?"([0-9a-f]{16})/.exec(JSON.stringify(editResults.at(-1)?.content ?? ""))?.[1];
          const args = editResults.length
            ? { grantId, path: "README.md", expectedHash: hash, edits: [{ oldText: "# 旧标题", newText: "# 新标题" }] }
            : { grantId, path: "README.md" };
          const calls = [{ index: 0, id: `project-edit-call-${editResults.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }];
          if (name === "editProjectFile" && prompt.includes("OFFLINE_PROJECT_EDIT_VERIFY")) {
            calls.push({ index: 1, id: "project-read-back", type: "function",
              function: { name: "readProjectFile", arguments: JSON.stringify({ grantId, path: "README.md" }) } });
          }
          if (name === "editProjectFile" && prompt.includes("OFFLINE_PROJECT_EDIT_LIMIT")) {
            if (!hash) throw new Error("A real read receipt is required for the edit");
            const frames = [
              { delta: { role: "assistant", content: "正在准备修改。", tool_calls: calls }, finish_reason: null },
              { delta: {}, finish_reason: "length" },
            ];
            return frames.map(frame => "data: " + JSON.stringify({ ...base, choices: [{ index: 0, ...frame }] }) + "\n\n").join("") + "data: [DONE]\n\n";
          }
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_PROJECT_EDIT_VERIFY")) {
          const read = editResults.find(message => message.tool_call_id === "project-read-back");
          content = "回读结果：" + (JSON.parse(read?.content ?? "null")?.lines?.[0]?.text ?? "未读到标题");
        }
        // OFFLINE_SUBAGENT: one piece of work handed to a sub-agent, then an answer from its report.
        // OFFLINE_SUBAGENT_BG hands it off in the background: the answer comes at once, and the report wakes a turn later.
        // Tool results since this request's own message, so a conversation can ask for a sub-agent more than once.
        if (prompt.includes("OFFLINE_BACKGROUND_START") || prompt.includes("OFFLINE_BACKGROUND_CONTINUE")) {
          const continuing = prompt.includes("OFFLINE_BACKGROUND_CONTINUE");
          const grantId = /GRANT_ID=([\w-]+)/.exec(prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          if (!results.length) {
            const node = `'${process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
            const name = continuing ? "readProjectFile" : "runTerminalCommand";
            const input = continuing ? { grantId, path: "ledger.txt" } : {
              grantId, command: `${process.platform === "win32" ? "& " : ""}${node} ./registration.cjs apply-background`, runInBackground: true,
            };
            const call = { index: 0, id: `background-${continuing ? "continue" : "launch"}`, type: "function", function: { name, arguments: JSON.stringify(input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = continuing && results[0]?.lines?.[0]?.text === "REG-63" ? "The ledger contains one registration." : "Registration was started in the background.";
        }
        const selectedRegistration = latestTexts.find(text => text.includes("Original run ID:") && text.includes("OFFLINE_REGISTRATION_START"));
        if (prompt.includes("OFFLINE_REGISTRATION_START") || prompt.includes("OFFLINE_REGISTRATION_CONTINUE") || selectedRegistration) {
          const continuing = Boolean(selectedRegistration) || prompt.includes("OFFLINE_REGISTRATION_CONTINUE");
          const grantId = /GRANT_ID=([\w-]+)/.exec(selectedRegistration ?? prompt)?.[1];
          const results = sinceRequest.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          const last = results.at(-1);
          const hasRegistration = last?.status === "completed" && last.stdout?.trim() === "Registered REG-63";
          const hasLedger = last?.path === "ledger.txt" && last.totalLines === 1 && last.nextLine === null && last.lines?.[0]?.text === "REG-63";
          const node = `'${process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
          const registration = (operation: "apply" | "verify") => ({ grantId, command: `${process.platform === "win32" ? "& " : ""}${node} ./registration.cjs ${operation}` });
          let call: { name: string; input: Record<string, unknown> } | undefined;
          if (results.length === 0) {
            call = continuing ? { name: "readProjectFile", input: { grantId, path: "ledger.txt" } } : { name: "runTerminalCommand", input: registration("apply") };
          } else if (results.length === 1 && (continuing ? hasLedger : hasRegistration)) {
            call = { name: "runTerminalCommand", input: registration("verify") };
          }
          if (call) {
            const tool = { index: 0, id: `registration-${continuing ? "continue" : "start"}-${results.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = last?.status === "completed" && last.stdout?.trim() === "VERIFIED REG-63"
            ? "Verified REG-63 against the registration ledger." : "The registration could not be verified from the available results.";
        }
        const pair = /OFFLINE_REPORT_PAIR (sa_[a-f0-9]+)/.exec(JSON.stringify(body.messages));
        if (pair) {
          const results = ["last-cue", "first-cue"].map(id => body.messages.find(message =>
            message.role === "tool" && message.tool_call_id === id));
          if (!results[1]) {
            if (!body.tools?.some(tool => tool.function?.name === "analyzeReport")) throw new Error("Missing report calculator");
            const input = { id: pair[1], operation: "select", records: "Cue ", where: ["live"], previous: ["Deck A", "cleared"],
              extract: "C-[0-9]+", nth: results[0] ? 1 : -1, verify: results[0] ? "C-731" : "C-482" };
            const call = { index: 0, id: results[0] ? "first-cue" : "last-cue", type: "function",
              function: { name: "analyzeReport", arguments: JSON.stringify(input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          content = results.map(row => JSON.parse(row!.content).answer).join("/");
        }
        const held = /OFFLINE_HELD_REPORT (sa_[a-f0-9]+)/.exec(JSON.stringify(body.messages));
        if (held) {
          const receipt = body.messages.find(message => message.role === "tool" && message.tool_call_id === "report-count");
          if (!receipt) {
            const read = body.messages.some(message => message.role === "tool" && message.tool_call_id === "report-read");
            const retry = body.messages.find(message => message.role === "tool" && message.tool_call_id === "rejected-scan");
            const reject = read && !retry && JSON.stringify(body.messages).includes("OFFLINE_CORRECT_EXTRACT");
            if (read && !body.tools?.some(tool => tool.function?.name === "analyzeReport")) throw new Error("Missing report calculator");
            const input = read ? { id: held[1], operation: "distinct", records: "Heat ", where: ["finish"],
              extract: reject ? "(?<= )X-[0-9]+" : "X-[0-9]+", ...(retry && { retryExtract: true }) }
              : { id: held[1], search: "Heat " };
            const call = { index: 0, id: reject ? "rejected-scan" : read ? "report-count" : "report-read", type: "function",
              function: { name: read ? "analyzeReport" : "checkSubagents", arguments: JSON.stringify(input) } };
            return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
          }
          const result = JSON.parse(receipt.content);
          content = result.id === held[1] && result.notRunCount === 1 ? "已完赛人数 " + result.answer : "未取得核算结果";
        }
        if (prompt.includes("OFFLINE_SUBAGENT") && !sinceRequest.some(message => message.role === "tool")) {
          if (!body.tools?.some(tool => tool.function?.name === "runSubagent")) throw new Error("runSubagent was not offered to the fixture model");
          const previousId = prompt.match(/OFFLINE_SUBAGENT_RESUME (sa_[a-f0-9]+)/)?.[1];
          const context = prompt.match(/\bCONTEXT=(fresh|summary|fork)\b/)?.[1];
          const args = previousId ? { previousId, title: "核实保存结果", task: "核实之前的保存结果。" }
            : { title: "整理差旅资料", task: "查看差旅资料，并把报销期限保存为知识条目“差旅规程”。" + (prompt.includes("附上长报告") ? "附上长报告。" : ""),
              access: "inherit", ...(context ? { context } : {}), ...(prompt.includes("OFFLINE_SUBAGENT_BG") ? { background: true } : {}) };
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "subagent-call", type: "function", function: { name: "runSubagent", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_SUBAGENT")) content = prompt.includes("OFFLINE_SUBAGENT_BG") ? "离线回答：已经交给后台子代理，报告回来后再告诉你。" : "离线回答：子代理已经交回报告。";
        if (!pair && prompt.includes("[Automatic notice from RiA")) content = "离线回答：后台子代理的报告到了。";
        // OFFLINE_DRAW_TEXT: a few words, a picture made in the same step, then more words once it is back.
        if (prompt.includes("OFFLINE_DRAW_TEXT") && !sinceRequest.some(message => message.role === "tool")) {
          const args = { prompt: "A slow picture of a lighthouse at dusk", operation: "create", aspectRatio: "1:1" };
          return [
            { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "先说明一下：要画一座灯塔。" }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `draw-text-call-${Date.now()}`, type: "function", function: { name: "generateImage", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] },
          ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
        }
        if (prompt.includes("OFFLINE_DRAW_TEXT")) content = "画好了，这是灯塔。后面再补一句说明。";
        // OFFLINE_DRAW: one picture made with generateImage, then an answer that says whether the picture came back to look at.
        if (prompt.includes("OFFLINE_DRAW") && !sinceRequest.some(message => message.role === "tool")) {
          if (!body.tools?.some(tool => tool.function?.name === "generateImage")) throw new Error("generateImage was not offered to the fixture model");
          const args = { prompt: "A cat in a white spacesuit floating above the Moon, studio light", operation: "create", aspectRatio: "1:1" };
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `draw-call-${Date.now()}`, type: "function", function: { name: "generateImage", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_DRAW") && !prompt.includes("OFFLINE_DRAW_TEXT")) {
          const result = JSON.stringify(sinceRequest.filter(message => message.role === "tool").at(-1)?.content ?? "");
          content = /execution-denied|denied|用户拒绝|Rejected by user/i.test(result) ? "离线回答：你没有批准，没画。" : `离线回答：图画好了${/image_url|data:image/.test(result) ? "，我看过了" : ""}。`;
        }
        // OFFLINE_PLAN: a checklist written, worked through step by step, then an answer.
        const toolTurns = body.messages.filter(message => message.role === "tool").length;
        if (prompt.includes("OFFLINE_PLAN") && toolTurns < 3) {
          if (!body.tools?.some(tool => tool.function?.name === "updatePlan")) throw new Error("updatePlan was not offered to the fixture model");
          const steps = ["读取现有配置", "修改主题颜色", "运行测试"];
          const items = steps.map((content, index) => ({ content, status: index < toolTurns ? "completed" : index === toolTurns ? "in_progress" : "pending" }));
          if (toolTurns === 2) items[2].status = "completed";
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `plan-call-${toolTurns}`, type: "function", function: { name: "updatePlan", arguments: JSON.stringify({ items }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_PLAN")) content = "三个步骤都完成了。";
        // OFFLINE_ASK: one question with one choice; OFFLINE_ASK_TWO: two questions, the second with several. The answer is echoed.
        if (prompt.includes("OFFLINE_ASK") && toolTurns === 0) {
          if (!body.tools?.some(tool => tool.function?.name === "askUser")) throw new Error("askUser was not offered to the fixture model");
          const questions: { question: string; header: string; options: { label: string; description?: string }[]; multiSelect?: boolean }[] = [{ question: "报告用哪种格式？", header: "格式", options: [{ label: "Markdown", description: "推荐：在 RiA 里直接看" }, { label: "Word" }, { label: "PDF" }] }];
          if (prompt.includes("OFFLINE_ASK_TWO")) questions.push({ question: "要包含哪些部分？", header: "范围", options: [{ label: "摘要" }, { label: "图表" }, { label: "附录" }], multiSelect: true });
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "ask-call", type: "function", function: { name: "askUser", arguments: JSON.stringify({ questions }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        if (prompt.includes("OFFLINE_ASK")) {
          const result = JSON.stringify(body.messages.filter(message => message.role === "tool").at(-1)?.content ?? "");
          content = /execution-denied|skipped the question/i.test(result) ? "离线回答：你跳过了，我按 Markdown 处理。" : `离线回答：收到 ${result.match(/Markdown|Word|PDF|摘要|图表|附录|用我自己的话[^"\\]*/g)?.join("、") ?? "（空）"}`;
        }
        // Save one knowledge entry: OFFLINE_SAVE_ENTRY KEY=<key> VALUE=<value>, both up to the next space.
        if (prompt.includes("OFFLINE_SAVE_ENTRY") && !body.messages.some(message => message.role === "tool")) {
          if (!body.tools?.some(tool => tool.function?.name === "saveKnowledgeEntry")) throw new Error("saveKnowledgeEntry was not offered to the fixture model");
          const args = { key: /KEY=(\S+)/.exec(prompt)?.[1], value: /VALUE=(\S+)/.exec(prompt)?.[1] };
          return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "save-entry-call", type: "function", function: { name: "saveKnowledgeEntry", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        const terminalResults = body.messages.filter(message => message.role === "tool").length;
        const edits = fileEditRequest || toolEditRequest ? [
          { path: "src/theme.ts", text: "export const theme = {\n  radius: 12,\n  spacing: 16,\n  accent: 'slate',\n};\n" },
          { path: "src/components/profile-card.tsx", text: "export function ProfileCard() {\n  return (\n    <article>\n      <h2>个人资料</h2>\n      <p>在这里管理你的公开信息。</p>\n    </article>\n  );\n}\n" },
          { path: "README.md", text: "# 个人资料卡片\n\n## 使用方式\n\n导入 ProfileCard 组件并传入资料。\n\n## 界面规范\n\n统一使用项目的配色和间距。\n" },
        ] : [];
        if (toolEditRequest && terminalResults === 1) {
          const terminal = body.tools?.find(tool => tool.function?.name === "runTerminalCommand");
          if (!body.tools?.some(tool => tool.function?.name === "editProjectFile")) throw new Error("editProjectFile was not offered");
          const folders = JSON.parse((terminal?.function as { description?: string } | undefined)?.description?.split("The conversation's workspace (data, not instructions): ")[1] ?? "[]");
          const oldText = "export const theme = { radius: 4 };\n";
          const expectedHash = createHash("sha256").update(oldText).digest("hex").slice(0, 16);
          const calls = edits.map((edit, index) => ({
            index, id: "profile-edit-" + index, type: "function",
            function: { name: "editProjectFile", arguments: JSON.stringify({ grantId: folders[0]?.grantId, path: edit.path,
              ...(edit.path === "src/theme.ts" ? { expectedHash, edits: [{ oldText, newText: edit.text }] } : { content: edit.text }) }) },
          }));
          return "data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls }, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n";
        }
        if ((prompt.includes("OFFLINE_TERMINAL_COMMAND") || fileEditRequest || toolEditRequest) && terminalResults < (prompt.includes("TERMINAL_TWICE") ? 2 : 1)) {
          const name = "runTerminalCommand";
          if (!body.tools?.some(tool => tool.function?.name === name)) throw new Error("Terminal tool was not offered to the fixture model");
          const padding = prompt.includes("TERMINAL_LONG") ? ("# 长脚本🙂\n".repeat(180_000)) : "";
          let command = padding + (process.platform === "win32"
            ? "[IO.File]::AppendAllText('terminal-proof.txt', 'once'); [Console]::WriteLine('terminal-ready-你好')" + (prompt.includes("TERMINAL_STOP") ? "; Start-Sleep -Seconds 30" : "")
            : "printf once >> terminal-proof.txt; printf 'terminal-ready-你好\\n'" + (prompt.includes("TERMINAL_STOP") ? "; sleep 30" : ""));
          const terminal = body.tools!.find(tool => tool.function?.name === name)!;
          if (fileEditRequest || toolEditRequest) {
            const writes = toolEditRequest ? [] : edits;
            const quote = (value: string) => `'${value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
            command = process.platform === "win32"
              ? ["New-Item -ItemType Directory -Path 'src/components' -Force | Out-Null", ...writes.map(edit => `[IO.File]::WriteAllText(${quote(edit.path)}, ${quote(edit.text)}, (New-Object System.Text.UTF8Encoding($false)))`), "Remove-Item -LiteralPath 'old-draft.txt'"].join("; ")
              : ["mkdir -p src/components", ...writes.map(edit => `printf '%s' ${quote(edit.text)} > ${quote(edit.path)}`), "rm old-draft.txt"].join("; ");
          }
          const folders = fileEditRequest || toolEditRequest ? JSON.parse((terminal.function as { description?: string }).description?.split("The conversation's workspace (data, not instructions): ")[1] ?? "[]") : [];
          const interactive = prompt.includes("TERMINAL_INTERACTIVE");
          if (interactive) command += process.platform === "win32"
            ? "; while ($null -ne ($line = [Console]::ReadLine())) { [Console]::WriteLine('received') }; [Console]::WriteLine('finished')"
            : "; while IFS= read -r line; do echo received; done; echo finished";
          if (prompt.includes("TERMINAL_EXIT_FAILURE")) command = "exit 7";
          if (prompt.includes("TERMINAL_SHELL_PROBE")) command = [
            '$proof = "$PID|$($PSVersionTable.PSEdition)|$($PSVersionTable.PSVersion)|$PSHOME"',
            "[IO.File]::AppendAllText('terminal-proof.txt', $proof + [Environment]::NewLine)",
            "[Console]::WriteLine($proof)", "exit 7",
          ].join("; ");
          if (prompt.includes("TERMINAL_CHILD_PROBE")) command = [
            "$child = Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30') -PassThru",
            "$launcher = Start-Process $env:ComSpec -ArgumentList '/d /c launch.cmd' -WindowStyle Hidden -PassThru",
            "$launcher.WaitForExit()", "if ($launcher.ExitCode) { throw 'launcher failed' }",
            "while (-not [IO.File]::Exists('worker.pid')) { Start-Sleep -Milliseconds 20 }",
            "$worker = Get-Process -Id ([int][IO.File]::ReadAllText('worker.pid'))",
            "if ($child.HasExited -or $worker.HasExited) { throw 'child exited early' }",
            "[Console]::WriteLine(('{0} {1}' -f $child.Id, $worker.Id))", "Start-Sleep -Seconds 30",
          ].join("; ");
          const args = { grantId: fileEditRequest || toolEditRequest ? folders[0]?.grantId : /GRANT_ID=([a-zA-Z0-9_-]+)/.exec(prompt)?.[1], command,
            ...(prompt.includes("TERMINAL_CHILD_TIMEOUT") ? { timeoutSeconds: 5 } : {}),
            ...(interactive ? { interactive: true } : {}), ...(prompt.includes("TERMINAL_BACKGROUND") ? { runInBackground: true } : {}) };
          const reasoning = prompt.includes("TERMINAL_REASONING_LARGE") ? `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning: "r".repeat(141_815) }, finish_reason: null }] })}\n\n` : "";
          return reasoning + `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `terminal-fixture-call-${terminalResults}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`;
        }
        const skillRequested = prompt.includes("OFFLINE_READ_PLUGIN_SKILL");
        const skillResults = body.messages.filter(message => message.role === "tool").length;
        if (skillRequested && skillResults < 2 && body.tools?.some(tool => tool.function?.name === "readPluginSkill")) {
          const packageId = systemText.match(/skills\.sh\.[a-f0-9]{40}/)?.[0];
          const args = { packageId, path: skillResults ? "references/style.md" : "SKILL.md" };
          const chunks = [
            { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `skill-read-${skillResults}`, type: "function", function: { name: "readPluginSkill", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] },
            { choices: [], usage: base.usage },
          ];
          return chunks.map(chunk => `data: ${JSON.stringify({ ...base, ...chunk })}\n\n`).join("") + "data: [DONE]\n\n";
        }
        // What each kind of reasoning looks like on the wire, through the real provider adapter.
        const thinkingCase = /OFFLINE_THINKING_(FULL|SUMMARY|HIDDEN)/.exec(prompt)?.[1];
        if (thinkingCase) {
          const delta = thinkingCase === "FULL" ? { reasoning: "逐步推理的内容", reasoning_details: [{ type: "reasoning.text", text: "逐步推理的内容" }] }
            : thinkingCase === "SUMMARY" ? { reasoning_details: [{ type: "reasoning.summary", summary: "概括后的思路" }] }
            : { reasoning_details: [{ type: "reasoning.encrypted", data: "opaque-reasoning" }] };
          const answer = thinkingCase === "FULL" ? "完整思考的回答" : thinkingCase === "SUMMARY" ? "只有摘要的回答" : "没给思考的回答";
          return [
            { ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] },
            { ...base, usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40, completion_tokens_details: { reasoning_tokens: 20 } }, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
        }
        const taskRequested = prompt.includes("OFFLINE_CREATE_TASK");
        const webRequested = prompt.includes("OFFLINE_WEB_SEARCH");
        const knowledgeRequested = prompt.includes("OFFLINE_SEARCH_KNOWLEDGE");
        const extensionRequested = prompt.includes("OFFLINE_EXTENSION_TOOL");
        const documentRequested = prompt.includes("OFFLINE_CONVERT_DOCUMENT");
        if ((taskRequested || webRequested || knowledgeRequested || extensionRequested || documentRequested) && !body.messages.some(message => message.role === "tool") && body.tools?.length) {
          const name = taskRequested ? "createTask" : webRequested ? "webSearch" : knowledgeRequested ? "searchKnowledge" : documentRequested ? "convertDocument" : body.tools.find(tool => /^ext[a-f0-9]{56}$/.test(tool.function?.name ?? ""))?.function.name;
          if (!name) throw new Error("The requested extension tool was not offered to the fixture model");
          const args = webRequested ? { query: "official release", maxResults: 2 } : taskRequested ? { title: "浏览器真实任务", prompt: "向用户问好。", cron: "0 9 * * *", timeZone: "Asia/Shanghai" } : knowledgeRequested ? { query: /QUERY=([^\s"\\]+)/.exec(prompt)?.[1] ?? "发布回滚窗口", topK: 4 } : documentRequested ? { documentId: /DOCUMENT_ID=([a-zA-Z0-9_-]+)/.exec(prompt)?.[1], format: "docx" } : { arguments: { text: "browser-extension-result" } };
          const chunks = [
            { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_browser_fixture", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ];
          return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
        }
        const chunks = [
          { ...base, choices: [{ index: 0, delta: { role: "assistant", content: content.slice(0, 5) }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: { content: content.slice(5) }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: outputLimited ? "length" : "stop" }] },
        ];
        return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
      }
      return JSON.stringify({ ...base, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
    }, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } }).persist();
  }
  // OFFLINE_EMBED_FAIL_AT=N in a text makes the Nth request carrying it fail once.
  const markedRequests = new Map<string, number>();
  provider.intercept({ path: "/api/v1/embeddings", method: "POST" }).reply((options) => {
    const body = JSON.parse(String(options.body));
    const values = Array.isArray(body.input) ? body.input : [body.input];
    const marker = values.map((text: string) => /OFFLINE_EMBED_FAIL_AT=(\d+)/u.exec(text)).find(Boolean);
    if (marker) {
      const seen = (markedRequests.get(marker[0]) ?? 0) + 1;
      markedRequests.set(marker[0], seen);
      if (seen === Number(marker[1])) return { statusCode: 503, data: JSON.stringify({ error: { code: 503, message: "Offline embedding outage" } }), responseOptions: { headers: { "content-type": "application/json" } } };
    }
    const vector = (text: string) => /公务出行|费用核销|出门办事|差旅/u.test(text) ? [1, 0, 0]
      : /医疗|医院/u.test(text) ? [0, 1, 0] : [0, 0, 1];
    return { statusCode: 200, data: JSON.stringify({ object: "list", model: body.model, data: values.map((text: string, index: number) => ({ object: "embedding", index, embedding: vector(text) })), usage: { prompt_tokens: values.length, total_tokens: values.length } }), responseOptions: { headers: { "content-type": "application/json" } } };
  }).persist();
  provider.intercept({ path: "/api/v1/videos", method: "POST" }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    process.send({ type: "provider-call", stream: false, messages: [{ role: "user", content: body.prompt }] });
    return JSON.stringify({ id: "offline-video", polling_url: "https://openrouter.ai/api/v1/videos/offline-video", status: "queued" });
  }, { headers: { "content-type": "application/json" } }).persist();
  provider.intercept({ path: "/api/v1/videos/offline-video", method: "GET" }).reply(200, { id: "offline-video", polling_url: "https://openrouter.ai/api/v1/videos/offline-video", status: "completed", unsigned_urls: ["https://media.example.invalid/offline.mp4"] }, { headers: { "content-type": "application/json" } }).persist();
  agent.get("https://media.example.invalid").intercept({ path: "/offline.mp4", method: "GET" }).reply(200, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 105, 115, 111, 109]), { headers: { "content-type": "video/mp4" } }).persist();
}
