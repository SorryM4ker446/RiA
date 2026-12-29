import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { APICallError, InvalidToolInputError, NoSuchToolError } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const { createChat } = await import("@/lib/chat/store");
const { decodePersistedAssistantToolMessage, readToolError } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI, editRequiresResend } = await import("@/features/chat/page-utils");
const { createTurnFailureReader, describeTurnFailure, ToolRunError } = await import("@/lib/chat/tool-failure");
const { ApiError } = await import("@/lib/server/api-error");
const { getApiErrorFix, getApiErrorMessage } = await import("@/lib/api-error-message");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const post = (body: unknown) => chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));

/** The model's first step calls the tool with this input; its next step answers. */
function callOnce(t: TestContext, toolName: string, input: unknown) {
  const prompts: LanguageModelV3Prompt[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(options.prompt);
    const first = prompts.length === 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) controller.enqueue({ type: "tool-call", toolCallId: "call-1", toolName, input: JSON.stringify(input) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "换个方式" }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  return prompts;
}
const ask = async () => {
  const chat = await createChat({ title: "Tool failure" });
  await (await post({ chatId: chat.id, messages: [{ id: `user-${chat.id}`, role: "user", parts: [{ type: "text", text: "明天提醒我" }] }] })).text();
  const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  return { row, tool: decodePersistedAssistantToolMessage(row.content)?.tools[0] };
};

test("a call refused for bad input records why and what was sent, not an unavailable model", async t => {
  const input = { title: "交周报", prompt: "提醒我交周报。", runAt: "tomorrow 10:00", timeZone: "Asia/Shanghai" };
  const prompts = callOnce(t, "createTask", input);
  const { row, tool } = await ask();
  assert.equal(tool?.state, "output-error");
  assert.deepEqual(tool?.input, input, "the record shows what the model sent");
  const shown = readToolError(tool!.errorText!);
  assert.match(shown, /模型填写的工具参数不正确/);
  assert.match(shown, /runAt: .*YYYY-MM-DDTHH:mm/);
  assert.doesNotMatch(shown, /模型服务|Type validation failed/);
  // The model is still told, in full, so it can correct the call.
  assert.match(JSON.stringify(prompts[1]), /Invalid input for tool createTask/);
  // And the record reads the same after a reload.
  const part = mapStoredMessagesToUI([row]).uiMessages[0].parts.find(item => item.type === "tool-createTask") as { input?: unknown; errorText?: string };
  assert.deepEqual(part.input, input);
  assert.equal(readToolError(part.errorText!), shown);
});

test("each kind of failure says what it is", () => {
  const invalid = new InvalidToolInputError({ toolName: "createTask", toolInput: "{}", cause: { issues: [{ code: "invalid_type", path: ["title"], message: "Required" }, { code: "custom", path: ["dueDate"], message: "日期不对" }] } });
  assert.equal(describeTurnFailure(invalid).message, "模型填写的工具参数不正确：title: Required; 日期不对");
  assert.equal(describeTurnFailure(invalid).details, undefined);
  const rejectedScan = new InvalidToolInputError({ toolName: "analyzeReport", toolInput: "{}",
    cause: { issues: [{ code: "custom", path: ["where", 0], message: "Single line required." }] } });
  const read = createTurnFailureReader();
  assert.deepEqual(read(rejectedScan).details, { reason: "invalid-report-input" });
  assert.match(read(rejectedScan).message, /where\.0: Single line required/);
  assert.deepEqual(read(rejectedScan.message).details, { reason: "invalid-report-input" });
  assert.equal(describeTurnFailure(new InvalidToolInputError({ toolName: "x", toolInput: "{}", cause: new Error("bad") })).message, "模型填写的工具参数不正确");
  assert.equal(describeTurnFailure(new NoSuchToolError({ toolName: "madeUp" })).message, "模型调用了不存在的工具：madeUp");
  const thrown = new ToolRunError(new TypeError("secret internal detail"));
  assert.equal(thrown.message, "secret internal detail", "the model still reads the original");
  assert.equal(describeTurnFailure(thrown).message, "工具执行失败");
  const known = new ApiError({ code: "NOT_FOUND", message: "没找到" });
  assert.equal(describeTurnFailure(known), known, "a failure that already says what it is stays as it is");
  // Anything else really is the provider, and that is still what it says.
  assert.equal(describeTurnFailure(new Error("socket hang up")).message, "模型服务暂时不可用，请稍后重试。");
});

test("refused context goes to compaction while ordinary provider failures keep their retry policy", async () => {
  const { retryDelay } = await import("@/lib/models/model-retry");
  const { canFallback } = await import("@/lib/models/usage");
  for (const refusal of [
    new Error("Prompt is too long"),
    { data: { contextOverflow: true } },
    { data: { error: { code: "context_length_exceeded" } } },
    { statusCode: 409, data: { code: "context_length_exceeded" } },
    { statusCode: 413, responseBody: "Maximum context length exceeded" },
  ]) {
    assert.equal(canFallback(refusal), false);
    assert.equal(retryDelay(refusal, 0), null);
    assert.equal(describeTurnFailure(refusal).code, "CONTEXT_LIMIT");
  }
  for (const statusCode of [408, 409, 503]) {
    const transient = Object.assign(new Error("Prompt is too long"), { statusCode });
    assert.equal(canFallback(transient), statusCode === 503);
    assert.notEqual(retryDelay(transient, 0), null);
    assert.equal(describeTurnFailure(transient).code, "UPSTREAM_FAILED");
  }
  assert.equal(describeTurnFailure(new ToolRunError(new Error("Prompt is too long"))).code, "INTERNAL_ERROR");
});

test("the second report of a refused call says the same as the first, and only that one is recognized", () => {
  const read = createTurnFailureReader();
  const refused = new InvalidToolInputError({ toolName: "createTask", toolInput: "{}", cause: { issues: [{ code: "custom", path: ["dueDate"], message: "日期不对" }] } });
  const first = read(refused);
  assert.equal(read(refused.message), first);
  assert.equal(read("some other text").message, "模型服务暂时不可用，请稍后重试。");
  assert.equal(createTurnFailureReader()(refused.message).message, "模型服务暂时不可用，请稍后重试。", "another turn knows nothing of it");
});

test("a stored error reads as a sentence, and older plain text stays readable", () => {
  assert.equal(readToolError(JSON.stringify({ error: { code: "X", message: "原因", details: {} } })), "原因");
  assert.equal(readToolError("plain failure"), "plain failure");
  assert.equal(readToolError("{\"unexpected\":1}"), "{\"unexpected\":1}");
  assert.equal(readToolError("null"), "null");
});

test("editing an earlier chat prompt preserves subsequent user messages", () => {
  const message = (id: string, role: "user" | "assistant") => ({ id, role, parts: [] });
  const messages = [message("q1", "user"), message("a1", "assistant"), message("q2", "user"), message("a2", "assistant")];
  const media = { images: {}, videos: {} };
  assert.equal(editRequiresResend(messages, "q1", "chat", media), true);
  assert.equal(editRequiresResend(messages, "q2", "chat", media), false, "its own answer does not count");
  assert.equal(editRequiresResend(messages, "missing", "chat", media), false);
});

test("a provider's refusal says what to fix when waiting will not help, and names where", () => {
  const status = (statusCode: number) => describeTurnFailure(Object.assign(new Error(`HTTP ${statusCode}`), { statusCode }), "OpenRouter");
  const rejected = status(401);
  assert.equal(rejected.code, "CONFIGURATION_ERROR");
  assert.match(rejected.message, /OpenRouter 拒绝了 API 密钥/);
  assert.deepEqual(rejected.details, { fix: "apiKeys" });
  assert.match(status(403).message, /OpenRouter 拒绝了这次请求/);
  const missing = status(404);
  assert.equal(missing.code, "CONFIGURATION_ERROR");
  assert.deepEqual(missing.details, { fix: "models" });
  assert.match(missing.message, /不再提供这个模型/);
  assert.match(status(429).message, /限制请求频率/);
  assert.match(status(402).message, /OpenRouter 账户余额不足/);
  assert.match(status(402).message, /密钥限额/);
  // A server error is the one a later try can fix.
  assert.equal(status(503).message, "模型服务暂时不可用，请稍后重试。");
  // Without the provider's name the sentence still reads.
  assert.match(describeTurnFailure(Object.assign(new Error("x"), { statusCode: 401 })).message, /^模型服务 ?拒绝了 API 密钥/);
});

test("a rejected key reaches the page as a fix it can offer, not as an outage", async t => {
  const calls = t.mock.method(languageModel, "doStream", async () => { throw new APICallError({ message: "No auth credentials found", url: "https://openrouter.ai/api/v1/chat/completions", requestBodyValues: {}, statusCode: 401, isRetryable: false }); });
  const chat = await createChat({ title: "Rejected key" });
  const body = await (await post({ chatId: chat.id, messages: [{ id: `user-${chat.id}`, role: "user", parts: [{ type: "text", text: "你好" }] }] })).text();
  const errorText = body.split("\n").filter(line => line.startsWith("data: ")).map(line => { try { return JSON.parse(line.slice(6)); } catch { return null; } }).find(event => event?.type === "error")?.errorText;
  assert.ok(errorText, "the answer ended with an error");
  assert.equal(getApiErrorFix(errorText), "apiKeys");
  assert.match(getApiErrorMessage(errorText), /拒绝了 API 密钥/);
  assert.doesNotMatch(getApiErrorMessage(errorText), /暂时不可用/);
  assert.equal(calls.mock.callCount(), 1, "a rejected key is not retried");
});

test("a provider's status is found through the wrappers the SDK puts around it, and what already says what it is stays", async () => {
  const { describeProviderFailure, providerStatusOf } = await import("@/lib/models/provider-errors");
  const refused = Object.assign(new Error("401"), { statusCode: 401 });
  assert.equal(providerStatusOf({ lastError: refused }), 401, "a retry wrapper");
  assert.equal(providerStatusOf({ cause: { cause: refused } }), 401, "a cause chain");
  assert.equal(providerStatusOf(new Error("socket hang up")), undefined);
  assert.deepEqual((describeProviderFailure({ lastError: refused }, "DeepSeek") as InstanceType<typeof ApiError>).details, { fix: "apiKeys" });
  const known = new ApiError({ code: "VALIDATION_ERROR", message: "bad input" });
  assert.equal(describeProviderFailure(known), known);
  const timeout = Object.assign(new Error("slow"), { name: "TimeoutError" });
  assert.equal(describeProviderFailure(timeout), timeout);
});
