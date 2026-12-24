import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3GenerateResult, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
function accountCalls() {
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
}
const chatRoute = await import("@/app/api/chat/route");
const { createChat } = await import("@/lib/chat/store");
const { runTaskAgent } = await import("@/lib/agents/task");
const { runInternalAgent } = await import("@/lib/agents/internal");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");

const subagents = await import("@/lib/agents/subagents");
const continuation = await import("@/lib/agents/subagent-continuation");
const liveTurns = await import("@/lib/chat/live-turns");
const { decodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const declineRoute = await import("@/app/api/conversations/[id]/messages/[messageId]/decline/route");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({}); await db.memory.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
type Step = { tool?: { name: string; input: unknown }; tools?: Array<{ name: string; input: unknown }>; text?: string; before?: (signal?: AbortSignal) => Promise<void> };
const isSubagent = (options: { prompt: unknown }) => JSON.stringify(options.prompt).includes("You are a sub-agent of RiA");

/** The parent turn streams; each sub-agent generates. Both follow their own script and record what they were offered. */
function script(t: TestContext, parent: Step[], subagent: (call: number, options: { prompt: unknown }) => Promise<Step> | Step) {
  const seen = { parent: [] as Array<{ tools: string[]; prompt: string }>, subagent: [] as Array<{ tools: string[]; prompt: string }> };
  t.mock.method(languageModel, "doStream", async (options: { tools?: Array<{ name: string }>; prompt: unknown; abortSignal?: AbortSignal }) => {
    const step = parent[seen.parent.length] ?? { text: "Done." };
    seen.parent.push({ tools: (options.tools ?? []).map(tool => tool.name), prompt: JSON.stringify(options.prompt) });
    await step.before?.(options.abortSignal);
    const calls = step.tools ?? (step.tool ? [step.tool] : []);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      calls.forEach((call, index) => controller.enqueue({ type: "tool-call", toolCallId: `parent-${seen.parent.length}-${index}`, toolName: call.name, input: JSON.stringify(call.input) }));
      if (!calls.length) { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: step.text ?? "Done." }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const original = languageModel.doGenerate.bind(languageModel);
  t.mock.method(languageModel, "doGenerate", async (options: { prompt: unknown; tools?: Array<{ name: string }> }): Promise<LanguageModelV3GenerateResult> => {
    if (!isSubagent(options)) return original(options as never);
    const call = seen.subagent.length;
    seen.subagent.push({ tools: (options.tools ?? []).map(tool => tool.name), prompt: JSON.stringify(options.prompt,
      (_key, value: unknown) => value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value) });
    const step = await subagent(call, options);
    const calls = step.tools ?? (step.tool ? [step.tool] : []);
    return {
      content: calls.length ? calls.map((tool, index) => ({ type: "tool-call" as const, toolCallId: `sub-${call}-${index}`, toolName: tool.name, input: JSON.stringify(tool.input) })) : [{ type: "text" as const, text: step.text ?? "Report." }],
      // Input counted roughly as a provider would, so the sub-agent's context planning sees how full the window is.
      finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: undefined }, warnings: [],
      usage: { ...usage, inputTokens: { ...usage.inputTokens, total: Math.ceil(JSON.stringify(options.prompt).length / 3), noCache: Math.ceil(JSON.stringify(options.prompt).length / 3) } },
      providerMetadata: { openrouter: { usage: { cost: 0.002 } } },
    };
  });
  return seen;
}
async function ask(chatId: string, text: string) {
  const message: UIMessage = { id: `user-${Date.now()}`, role: "user", parts: [{ type: "text", text }] };
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, messages: [message] }) }));
  assert.equal(response.status, 200, await response.clone().text());
  await wireText(response);
}
async function subagentOutputs(chatId: string) {
  const rows = await db.message.findMany({ where: { chatId, role: "assistant" } });
  return rows.flatMap(row => decodePersistedAssistantToolMessage(row.content)?.tools ?? []).filter(tool => tool.toolName === "runSubagent").map(tool => tool.output as { title: string; status: string; report: string; notRun: Array<{ tool: string }>; toolCalls: number });
}

async function reviewWorkspace(t: TestContext) {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-review-")));
  const grant = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-review-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  const { id: chatId } = await db.chat.create({ data: { title: "Review", workspaceGrantId: grant.id, approvalRule: "full" } });
  return { chatId, root, grantId: grant.id };
}

test("a stale parent turn cannot start a child in a newly selected workspace", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { grantId } = await reviewWorkspace(t);
  const seen = script(t, [{
    before: async () => { await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grantId } }); },
    tool: { name: "runSubagent", input: { title: "Read", task: "Inspect the project.", background: true } },
  }], () => ({ text: "Unexpected child" }));
  await ask(chatId, "Review the project.");
  assert.ok(seen.parent[0].tools.includes("runSubagent"));
  assert.equal(seen.subagent.length, 0);
  assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
});

async function reviewExtension(t: TestContext) {
  const { DEFERRAL_COUNT } = await import("@/tools/deferred");
  const id = randomUUID();
  await db.extension.create({ data: { id, name: "Review service", kind: "mcp-http", enabled: true, revision: 1, testedRevision: 1,
    config: { type: "mcp-http", url: "http://127.0.0.1:9/mcp" },
    tools: Array.from({ length: DEFERRAL_COUNT + 1 }, (_, i) => ({ name: `inspect_${i}`, description: "Inspect a record.",
      inputSchema: { type: "object", properties: {} }, enabled: true, alwaysLoad: i === 0 })) } });
  t.after(async () => { await db.extension.delete({ where: { id } }); });
  return id;
}

test("inherit only delegates extensions eligible at the parent's revision", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { externalToolId, externalToolIdPattern } = await import("@/lib/extensions/schema");
  const unchanged = await reviewExtension(t), changed = await reviewExtension(t);
  const pinned = externalToolId(unchanged, "inspect_0"), deferred = externalToolId(unchanged, "inspect_1");
  const names = [deferred, externalToolId(changed, "inspect_1")];
  const seen = script(t, [{
    before: async () => {
      await db.extension.update({ where: { id: changed }, data: { revision: 2, testedRevision: 2 } });
      names.push(externalToolId(await reviewExtension(t), "inspect_1"));
    },
    tool: { name: "runSubagent", input: { title: "Inspect", task: "Check the service.", access: "inherit" } },
  }], call => call === 0 ? { tool: { name: "findExtensionTools", input: { names } } } : { text: "Checked." });
  await ask(chatId, "Check the service.");
  assert.ok(seen.parent[0].tools.includes(externalToolId(changed, "inspect_0")));
  assert.ok(seen.subagent[0].tools.includes("findExtensionTools"));
  assert.deepEqual(seen.subagent[0].tools.filter(id => externalToolIdPattern.test(id)), [pinned]);
  assert.deepEqual(seen.subagent[1].tools.filter(id => externalToolIdPattern.test(id)).sort(), [pinned, deferred].sort());
});

test("an assistant without workspace reads cannot inspect directory availability through delegation", async t => {
  const { createChatToolSet } = await import("@/tools/execution");
  const { chatId, root } = await reviewWorkspace(t);
  await mkdir(join(root, "existing"));
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF, toolIds: ["runSubagent"] });
  for (const directory of ["existing", "missing"]) {
    await assert.rejects(async () => tools.runSubagent.execute!({ title: "Inspect", task: "Look for notes.", directory },
      { toolCallId: directory, messages: [] }), { code: "FORBIDDEN" });
  }
  assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
});

test("switching workspaces while a child is generating prevents review of an inherited extension", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { grantId } = await reviewWorkspace(t);
  const { externalToolId } = await import("@/lib/extensions/schema");
  const toolName = externalToolId(await reviewExtension(t), "inspect_0");
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "auto" } });
  const offers: string[][] = [];
  t.mock.method(languageModel, "doGenerate", async (options: { tools?: Array<{ name: string }> }) => {
    offers.push((options.tools ?? []).map(tool => tool.name));
    if (offers.length > 1) throw new Error("Unexpected review after a switch");
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grantId } });
    return { content: [{ type: "tool-call", toolCallId: "inspect", toolName, input: JSON.stringify({ arguments: {} }) }],
      finishReason: { unified: "tool-calls", raw: undefined }, usage, warnings: [] };
  });
  const result = await runTaskAgent({ chatId, task: "Inspect the service.", parentToolCallId: "inspect-parent",
    modelRef: CHAT_MODEL_REF, userText: ["Check the service."], access: "inherit", tools: [toolName] });
  assert.equal(result.status, "failed");
  assert.deepEqual(offers, [[toolName]]);
});

test("default delegation admits workspace reads but rejects hidden calls and extension discovery under full access", async t => {
  const { chatId, root, grantId } = await reviewWorkspace(t);
  const { contentHash } = await import("@/lib/project-files/text");
  const { externalToolId } = await import("@/lib/extensions/schema");
  const id = await reviewExtension(t);
  const pinned = externalToolId(id, "inspect_0"), deferred = externalToolId(id, "inspect_1");
  const file = { grantId, path: "notes.txt" }, original = "review-source-418";
  await writeFile(join(root, file.path), original);
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Check", task: "Review notes.txt." } } }], call => {
    if (!call) return { tools: [
      { name: "readProjectFile", input: file },
      { name: "findExtensionTools", input: { names: [deferred, "editProjectFile", "runTerminalCommand"] } },
    ] };
    // Simulate a provider returning calls for tools absent from its offer.
    if (call === 1) return { tools: [
      { name: "editProjectFile", input: { ...file, expectedHash: contentHash(Buffer.from(original)), edits: [{ oldText: original, newText: "changed" }] } },
      { name: "saveKnowledgeEntry", input: { key: "Unexpected save", value: "This was only a review." } },
      { name: "runTerminalCommand", input: { grantId, command: "echo unexpected" } },
    ] };
    return { text: "Review finished." };
  });
  await ask(chatId, "Review notes.txt in a sub-agent.");
  const parent = seen.parent[0].tools;
  assert.ok(parent.includes(pinned) && parent.includes("findExtensionTools") && !parent.includes(deferred));
  assert.ok(parent.includes("editProjectFile") && parent.includes("runTerminalCommand"));
  assert.ok(seen.subagent[0].tools.includes("readProjectFile"));
  assert.match(seen.subagent[1].prompt, /review-source-418/);
  assert.equal(seen.subagent.length, 3);
  for (const { tools } of seen.subagent) {
    for (const forbidden of [pinned, deferred, "editProjectFile", "editProjectFiles", "organizeProjectFile", "saveKnowledgeEntry",
      "runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand", "readTerminalLog"]) assert.ok(!tools.includes(forbidden), forbidden);
  }
  const steps = await db.agentStep.findMany({ where: { run: { chatId }, parentToolCallId: "parent-1-0" } });
  assert.ok(steps.some(step => step.toolName === "readProjectFile" && step.state === "done"));
  assert.ok(!steps.some(step => ["editProjectFile", "saveKnowledgeEntry", "runTerminalCommand"].includes(step.toolName ?? "")));
  assert.equal(await readFile(join(root, file.path), "utf8"), original);
  assert.equal(await db.memory.count({ where: { key: "Unexpected save" } }), 0);
});

test("the requested tool list narrows the template exactly, including an empty list", async t => {
  const { chatId } = await reviewWorkspace(t);
  const task = "Review the available evidence.";
  const seen = script(t, [
    { tool: { name: "runSubagent", input: { title: "Inspect", task, tools: ["readProjectFile"] } } },
    { tool: { name: "runSubagent", input: { title: "Compare", task, access: "inherit", tools: [] } } },
  ], () => ({ text: "Checked." }));
  await ask(chatId, task);
  const result = await runTaskAgent({ chatId, task, modelRef: CHAT_MODEL_REF, userText: [task], parentToolCallId: "review",
    toolIds: ["readProjectFile"], access: "inherit", tools: ["readProjectFile", "editProjectFile", "runTerminalCommand"] });
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(seen.subagent.map(call => call.tools), [["readProjectFile"], [], ["readProjectFile"]]);
});

test("a nonempty list with no eligible tools returns a correction before starting a child", async t => {
  const { t: translate } = await import("@/lib/locale");
  const { chatId } = await reviewWorkspace(t);
  const task = "Inspect the file.";
  const request = (tools: string[], background = false) => ({ tool: { name: "runSubagent", input: { title: "Inspect", task, tools, background } } });
  const seen = script(t, [
    request(["functions.readProjectFile"]),
    request(["editProjectFile", "findExtensionTools"], true),
    request(["readProjectFile", "editProjectFile"]),
  ], () => ({ text: "Done." }));
  await ask(chatId, task);
  assert.ok(seen.parent[1].prompt.includes(translate("server.subagent.noMatchingTools")));
  assert.deepEqual(seen.subagent.map(call => call.tools), [["readProjectFile"]]);
  assert.equal((await subagents.listSubagents(chatId)).length, 1);

  const result = await runTaskAgent({ chatId, task, modelRef: CHAT_MODEL_REF, userText: [task], parentToolCallId: "review",
    toolIds: ["searchProjectFiles"], tools: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.equal(result.error, translate("server.subagent.noMatchingTools"));
  assert.equal(seen.subagent.length, 1);
});

test("a directory-scoped delegation reads relative to its directory and cannot replay its history in another scope", async t => {
  const { chatId, root, grantId } = await reviewWorkspace(t);
  for (const directory of ["alpha", "beta"]) await mkdir(join(root, directory));
  await writeFile(join(root, "AGENTS.md"), "root-instructions-639");
  await writeFile(join(root, "alpha", "AGENTS.md"), "alpha-instructions-720");
  await writeFile(join(root, "notes.txt"), "root-only-137");
  await writeFile(join(root, "alpha", "notes.txt"), "inside-alpha-842");
  await writeFile(join(root, "beta", "notes.txt"), "inside-beta-561");
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Inspect", task: "Read notes.txt.", directory: "alpha" } } }],
    call => !call ? { tool: { name: "readProjectFile", input: { grantId, path: "notes.txt" } } } : { text: "The first reading is complete." });
  await ask(chatId, "Read the notes in alpha only.");
  const [first] = await subagents.listSubagents(chatId);
  assert.equal(first.status, "done");
  assert.match(seen.parent[0].prompt, /root-instructions-639/);
  assert.match(seen.subagent[0].prompt, /alpha-instructions-720/);
  assert.deepEqual([...seen.subagent[0].tools].sort(), ["listProjectDirectory", "readProjectFile", "searchProjectFiles"]);
  assert.match(seen.subagent[1].prompt, /inside-alpha-842/);
  assert.doesNotMatch(seen.subagent[1].prompt, /root-only-137|inside-beta-561/);
  assert.ok(first.runId);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId: first.runId, parentToolCallId: first.toolCallId,
    toolName: "readProjectFile", state: "done" } });
  const input = step.input as { delegatedDirectory?: string; path?: string };
  assert.equal(input.delegatedDirectory, "alpha");
  assert.equal(input.path, "notes.txt");
  const follow = { chatId, task: "Summarize the previous reading.", previousId: first.id, title: "Verify",
    parentToolCallId: "follow", modelRef: CHAT_MODEL_REF, documentCollections: [], userText: [], background: false };
  await assert.rejects(subagents.startSubagent({ ...follow, directory: "beta" }), { code: "CONFLICT" });
  await assert.rejects(subagents.startSubagent(follow), { code: "CONFLICT" });
  assert.equal(seen.subagent.length, 2);
  const same = await subagents.startSubagent({ ...follow, directory: "alpha" });
  assert.equal((await same.outcome).status, "done");
  assert.match(seen.subagent[2].prompt, /The first reading is complete/);
  for (const { prompt } of seen.subagent) assert.doesNotMatch(prompt, /root-instructions-639/);
});

test("a task agent loads specialized tools without exposing excluded tools", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const path = await mkdtemp(join(tmpdir(), "ria-discovery-"));
  const grant = await createGrant({ path });
  t.after(async () => { await revokeGrant(grant.id); await rm(path, { recursive: true, force: true }); });
  const { id: chatId } = await db.chat.create({ data: { title: "Discovery", workspaceGrantId: grant.id } });
  const seen = script(t, [], call => call === 0
    ? { tool: { name: "findExtensionTools", input: { names: ["navigateProjectCode", "readExternalProjectFile"] } } }
    : { text: "Ready." });
  const task = "Look up the code navigation tool.";
  const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "discovery", userText: [task], access: "inherit" });
  assert.equal(result.status, "done");
  assert.ok(seen.subagent[0].tools.includes("findExtensionTools"), JSON.stringify(seen.subagent[0].tools));
  assert.ok(!seen.subagent[0].tools.includes("navigateProjectCode"));
  assert.ok(seen.subagent[1].tools.includes("navigateProjectCode"));
  assert.ok(!seen.subagent[1].tools.includes("readExternalProjectFile"));
});

test("a task agent refuses to send old workspace instructions after a switch during fallback", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-fallback-workspace-")));
  const grant = await createGrant({ path: root });
  t.after(async () => {
    clearChatDegradations();
    await revokeGrant(grant.id);
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "AGENTS.md"), "Initial workspace instructions");
  const chat = await db.chat.create({ data: { title: "Scope", workspaceGrantId: grant.id } });
  const settings = await getModelPreferences();
  settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences(settings);
  accountCalls();
  const seen = script(t, [], async () => {
    await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: null } });
    throw Object.assign(new Error("Primary unavailable"), { statusCode: 404 });
  });
  const result = await runTaskAgent({ task: "Review", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "switch",
    userText: ["Review"], toolIds: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.equal(seen.subagent.length, 1);
  assert.match(seen.subagent[0].prompt, /Initial workspace instructions/);
});

test("a child cannot resend history to a fallback summarizer after losing its workspace", async t => {
  const { chatId } = await reviewWorkspace(t);
  // Mocked usage from earlier turns must not change whether this window folds.
  await db.modelContextCalibration.deleteMany({});
  const settings = await getModelPreferences();
  settings.auxiliary = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  settings.contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await saveModelPreferences(settings);
  accountCalls();
  const prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    prompts.push(JSON.stringify(options.prompt));
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
    // An incomplete answer moves compaction to the fallback without a transport retry.
    return { content: [{ type: "text", text: "Incomplete" }], finishReason: { unified: "length", raw: "length" }, usage, warnings: [] };
  });
  const history = Array.from({ length: 8 }, (_, i) => [
    { role: "user" as const, content: `Check ${i}` },
    { role: "assistant" as const, content: `Result ${i}: ` + "1".repeat(2500) },
  ]).flat();
  const result = await runTaskAgent({ task: "Continue review", chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "compact",
    userText: ["Review"], history, toolIds: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.match(prompts[0], /Write a handoff/);
  assert.equal(prompts.length, 1);
});

test("a task agent refits its history for a smaller fallback and uses it for the handoff", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  t.after(clearChatDegradations);
  const fallback = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  const settings = await getModelPreferences();
  settings.chat.fallback = fallback;
  settings.contextLimits[`openrouter:${fallback.modelId}`] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await saveModelPreferences(settings);
  const summaries: string[] = [];
  providerState.chatFactory = (ref, options) => {
    if (!options?.onSwitch) summaries.push(ref.modelId);
    return observeLanguageModel(languageModel, ref, () => languageModel, options);
  };
  const seen = script(t, [], call => {
    if (!call) throw Object.assign(new Error("Primary unavailable"), { statusCode: 404 });
    return { text: "Report on fallback." };
  });
  const history = Array.from({ length: 8 }, (_, i) => [
    { role: "user" as const, content: `Check ${i}` },
    { role: "assistant" as const, content: `Result ${i}: ` + "1".repeat(2000) },
  ]).flat();
  const result = await runTaskAgent({ task: "Continue review", modelRef: CHAT_MODEL_REF, parentToolCallId: "switch",
    userText: ["Review"], history, toolIds: ["readProjectFile"] });
  assert.equal(result.status, "done", result.error);
  assert.equal(seen.subagent.length, 2);
  assert.deepEqual(seen.subagent[1].tools, seen.subagent[0].tools);
  assert.match(seen.subagent[0].prompt, /Result 0/);
  assert.match(seen.subagent[1].prompt, /Summary of earlier conversation[\s\S]*Result 7[\s\S]*Continue review/);
  assert.ok(seen.subagent[1].prompt.length < seen.subagent[0].prompt.length);
  assert.ok(summaries.length && summaries.every(model => model === fallback.modelId));
});

test("a read-only sub-agent can resolve workspace TypeScript symbols without terminal or edit tools", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-code-")));
  const grant = await createGrant({ path: root });
  try {
    await writeFile(join(root, "app.ts"), "import { render } from './view';\nrender();\n");
    await writeFile(join(root, "view.ts"), "export function render() {}\n");
    const { id: chatId } = await db.chat.create({ data: { title: "Find render", workspaceGrantId: grant.id } });
    const seen = script(t, [], call => call === 0
      ? { tool: { name: "navigateProjectCode", input: { grantId: grant.id, path: "app.ts", operation: "definition", line: 2, column: 1 } } }
      : { text: "Located the definition." });
    const task = "Find the definition of render used in app.ts.";
    const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "navigation",
      userText: [task], toolIds: ["readProjectFile"] });
    assert.equal(result.status, "done");
    assert.ok(seen.subagent[0].tools.includes("navigateProjectCode"));
    assert.ok(!seen.subagent[0].tools.includes("runTerminalCommand") && !seen.subagent[0].tools.includes("editProjectFile"));
    assert.match(seen.subagent[1].prompt, /view\.ts/);
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-code-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

for (const [scenario, title] of [
  ["held", "a sub-agent skips a read dependent on a held edit and can read the original file on its next step"],
  ["allowed", "a sub-agent reads the new contents after an allowed edit in the same batch"],
  ["invalid", "an invalid sub-agent edit blocks only later calls in provider order"],
] as const) {
  test(title, async t => {
    const approvalRule = scenario === "held" ? "ask" : "full";
    const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
    const { contentHash } = await import("@/lib/project-files/text");
    const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-edit-")));
    const grant = await createGrant({ path: root });
    try {
      const file = { grantId: grant.id, path: "notes.txt" };
      const original = "Draft notes\n";
      await writeFile(join(root, file.path), original);
      const { id: chatId } = await db.chat.create({ data: { title: "Revise notes", workspaceGrantId: grant.id, approvalRule } });
      const read = { name: "readProjectFile", input: file };
      const edit = { name: "editProjectFile", input: { ...file, expectedHash: contentHash(Buffer.from(original)),
        edits: [{ oldText: "Draft", newText: "Final" }] } };
      const held = approvalRule === "ask";
      const seen = script(t, [], call => {
        if (!call && scenario === "invalid") return { tools: [edit, read, { ...edit, input: { ...file, edits: [] } }, read] };
        if (!call && held) return { tools: [edit, read, { name: "runTerminalCommand", input: { grantId: grant.id, command: "echo verify" } }] };
        if (!call) return { tools: [edit, read] };
        if (held && call === 1) return { tool: read };
        return { text: "Checked the file." };
      });
      const task = "Change Draft to Final in notes.txt and check the result.";
      const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "revise",
        userText: [task], toolIds: ["editProjectFile", "readProjectFile", "runTerminalCommand"], access: "inherit" });
      assert.equal(result.status, "done", result.error);
      assert.equal(result.notRun.length, held ? 1 : 0);
      function output(step: number, toolCallId: string) {
        const prompt: LanguageModelV3Prompt = JSON.parse(seen.subagent[step].prompt);
        const part = prompt.filter(message => message.role === "tool").flatMap(message => message.content)
          .find(item => item.type === "tool-result" && item.toolCallId === toolCallId);
        assert.ok(part?.type === "tool-result" && part.output.type === "json", toolCallId);
        return part.output.value as { notRun?: boolean; skipped?: string; lines?: { text: string }[] };
      }
      const sameBatchRead = output(1, "sub-0-1");
      if (scenario === "invalid") assert.equal(output(1, "sub-0-3").skipped, "dependency-unmet");
      if (held) {
        assert.equal(output(1, "sub-0-0").notRun, true);
        assert.equal(output(1, "sub-0-2").skipped, "dependency-unmet");
        assert.equal(sameBatchRead.skipped, "dependency-unmet");
        assert.ok(!sameBatchRead.lines?.length);
      }
      const expected = held ? original : "Final notes\n";
      const observed = held ? output(2, "sub-1-0") : sameBatchRead;
      assert.equal(observed.lines?.[0].text, expected.trimEnd());
      assert.equal(await readFile(join(root, file.path), "utf8"), expected);
    } finally {
      await revokeGrant(grant.id);
      if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-edit-")) throw new Error("Unexpected test directory");
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("sub-agents see the authorized first frame with a vision model, but never receive pixels without vision or workspace access", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-image-")));
  const grant = await createGrant({ path: root });
  try {
    const webp = await sharp({ create: { width: 3, height: 3, channels: 3, background: "#256faa" } }).webp().toBuffer();
    await writeFile(join(root, "proof.webp"), webp);
    const frame = (await sharp(webp).png().toBuffer()).toString("base64");
    const allowed = await db.chat.create({ data: { title: "Inspect attached workspace", workspaceGrantId: grant.id } });
    const denied = await db.chat.create({ data: { title: "No workspace" } });
    const seen = script(t, [], call => call % 2 === 0
      ? { tool: { name: "readProjectFile", input: { grantId: grant.id, path: "proof.webp" } } } : { text: "Inspection ended." });
    const ask = (chatId: string, modelRef = CHAT_MODEL_REF) => runTaskAgent({ task: "Read proof.webp", chatId, modelRef,
      parentToolCallId: `parent-${seen.subagent.length}`, userText: ["Read proof.webp"], toolIds: ["readProjectFile"] });
    assert.equal((await ask(allowed.id)).status, "done");
    assert.ok(seen.subagent[1].prompt.includes(frame));
    assert.equal((await ask(allowed.id, { providerId: "openrouter", modelId: "deepseek/deepseek-v4-flash" })).status, "done");
    assert.ok(!seen.subagent[3].prompt.includes(frame));
    assert.equal((await ask(denied.id)).status, "done");
    assert.ok(!seen.subagent[5].prompt.includes(frame));
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-image-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});
const brief = { title: "Check the policy", task: "Find the travel policy and save it as a knowledge entry named Travel policy." };

test("a sub-agent gets the conversation's tools without questions, scheduling, the checklist, memory, history or more sub-agents, and reports back", async t => {
  const seen = script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }, { text: "Here is what it found." }], () => ({ text: "The policy says hotels are booked through the travel desk." }));
  const chat = await createChat({ title: "Sub-agent tools" });
  await ask(chat.id, "Look into the travel policy for me.");
  assert.ok(seen.parent[0].tools.includes("runSubagent"));
  const offered = seen.subagent[0].tools;
  for (const excluded of ["askUser", "createTask", "readWorkspaceActivity", "updatePlan", "runSubagent", "extractMemory", "readConversationHistory"]) assert.ok(!offered.includes(excluded), `${excluded} is not offered to a sub-agent`);
  assert.ok(offered.includes("searchKnowledge") && offered.includes("saveKnowledgeEntry"));
  assert.match(seen.subagent[0].prompt, /Find the travel policy/, "the brief is all it gets");
  assert.ok(!seen.subagent[0].prompt.includes("Look into the travel policy for me"), "nothing of the conversation itself");
  const [output] = await subagentOutputs(chat.id);
  assert.deepEqual([output.title, output.status, output.report], ["Check the policy", "done", "The policy says hotels are booked through the travel desk."]);
});

test("an action the approval rule would ask about is not run and is reported; under full access it runs; both are recorded under the sub-agent's call", async t => {
  accountCalls();
  const steps: Step[] = [{ tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value: "Hotels are booked through the travel desk." } } }, { text: "Saved what I could." }];
  for (const [rule, saved] of [["ask", false], ["full", true]] as const) {
    script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }, { text: "Done." }], call => steps[call] ?? { text: "Saved what I could." });
    const chat = await createChat({ title: `Sub-agent ${rule}` });
    await db.chat.update({ where: { id: chat.id }, data: { approvalRule: rule } });
    await db.memory.deleteMany({});
    await ask(chat.id, "Save the travel policy.");
    const [output] = await subagentOutputs(chat.id);
    assert.equal(output.status, "done");
    assert.equal(output.notRun.length, saved ? 0 : 1, `${rule}: what was not run is listed`);
    if (!saved) assert.match(output.notRun[0].tool, /知识条目|knowledge entry/i);
    assert.equal(await db.memory.count({ where: { key: "Travel policy" } }), saved ? 1 : 0, `${rule}: the entry is saved only when the rule allows it`);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, include: { steps: { orderBy: { position: "asc" } } } });
    const parent = run.steps.find(step => step.toolName === "runSubagent")!;
    const inner = run.steps.find(step => step.toolName === "saveKnowledgeEntry")!;
    assert.equal(inner.parentToolCallId, parent.toolCallId, "the sub-agent's call is recorded under the call that started it");
    assert.equal(inner.state, saved ? "done" : "skipped");
    assert.ok(Math.abs(run.spentCostUsd - 0.004) < 1e-9, `${rule}: both of its calls are added to the turn's cost (${run.spentCostUsd})`);
    t.mock.restoreAll();
    for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  }
});

test("sub-agents started in one step run at the same time", async t => {
  accountCalls();
  let entered = 0; let release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  const seen = script(t, [{ tools: [{ name: "runSubagent", input: { ...brief, title: "First" } }, { name: "runSubagent", input: { ...brief, title: "Second" } }] }, { text: "Both done." }], async call => {
    if (call < 2) {
      if (++entered === 2) release();
      // A second sub-agent that only started after the first finished would never arrive.
      await Promise.race([both, new Promise((_, reject) => setTimeout(() => reject(new Error("the sub-agents ran one after another")), 5_000))]);
    }
    return { text: `Report ${call}` };
  });
  const chat = await createChat({ title: "Parallel" });
  await ask(chat.id, "Do both.");
  assert.equal(seen.subagent.length, 2);
  const totals = await db.turnUsage.findFirstOrThrow({ where: { chatId: chat.id } });
  assert.equal(totals.calls, 4);
  assert.equal(totals.providerCalls, 2);
  assert.equal(totals.providerUsd, 0.004);
  assert.equal(totals.outputTokens, 20);
  assert.deepEqual((await subagentOutputs(chat.id)).map(output => output.status), ["done", "done"]);
});

test("a task agent keeps its tools after repeated empty searches without warning its parent", async t => {
  const chat = await createChat({ title: "Research" });
  const queries = ["rules", "policy", "handbook"];
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Lookup", task: "Look up the policy." } } }],
    call => call < queries.length ? { tool: { name: "searchKnowledge", input: { query: queries[call] } } }
      : { text: "No matching sources." });
  await ask(chat.id, "Find the policy.");
  assert.deepEqual(seen.subagent.map(step => step.prompt.includes("Change approach")), [false, false, false, true]);
  assert.ok(seen.subagent[3].tools.includes("searchKnowledge"));
  assert.equal(seen.parent.length, 2);
  assert.doesNotMatch(seen.parent[1].prompt, /Change approach/);
  assert.match(seen.parent[1].prompt, /No matching sources/);
});

test("invalid input feedback tracks the schema problem across queries in both loops", async t => {
  const chat = await createChat({ title: "Invalid inputs" });
  const invalid = ["a", "b", "c", "d"].map((query, i) => ({
    tool: { name: "searchKnowledge", input: i === 3 ? { query: "" } : { query, topK: 0 } },
  }));
  const seen = script(t, [...invalid, { text: "No data." }], call => invalid[call] ?? { text: "No data." });
  await ask(chat.id, "Look it up.");
  await runTaskAgent({ task: "Look it up.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "lookup", userText: [] });
  for (const calls of [seen.parent, seen.subagent]) {
    assert.deepEqual(calls.map(call => call.prompt.includes("Change approach")), [false, false, false, true, false]);
    assert.ok(calls[3].tools.includes("searchKnowledge"));
  }
});

for (const response of ["text", "refused tool call"]) {
  test(`a revision during a tool-free final answer with ${response} gets a fresh tool offer in the same turn`, async t => {
    const { currentTurn } = await import("@/lib/models/call-slots");
    const chat = await createChat({ title: "New instructions" });
    const tool = { name: "searchKnowledge", input: { query: "reviews" } };
    const seen = script(t, [
      ...Array.from({ length: 4 }, () => ({ tool })),
      { ...(response === "text" ? { text: "No reviews available." }
        : { tool: { name: "saveKnowledgeEntry", input: { key: "unrequested", value: "never write" } } }), before: async () => {
        const steering = currentTurn()!.steering!;
        assert.ok(steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: "Try invoices too." }));
      } },
      { tool: { name: "searchKnowledge", input: { query: "invoices" } } },
      { text: "No invoices either." },
    ], () => assert.fail("no delegation"));
    await ask(chat.id, "Find reviews.");
    assert.match(seen.parent[4].prompt, /Finish now/);
    assert.deepEqual(seen.parent[4].tools, []);
    assert.match(seen.parent[5].prompt, /Try invoices too/);
    assert.doesNotMatch(seen.parent[5].prompt, /Finish now/);
    assert.ok(seen.parent[5].tools.includes("searchKnowledge"));
    assert.match(seen.parent[6].prompt, /empty-library/);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, include: { steps: true } });
    assert.equal(run.steps.filter(step => step.toolName === "searchKnowledge").length, 5);
    assert.equal(run.steps.some(step => step.toolName === "saveKnowledgeEntry"), false);
    assert.equal(await db.memory.count(), 0);
    assert.match(run.goal, /Try invoices too/);
  });
}

test("a refused report write keeps the number of completed tool calls in the failed record", async t => {
  const chat = await createChat({ title: "Report rejected" });
  script(t, [], call => call === 0 ? { tool: { name: "searchKnowledge", input: { query: "inventory" } } }
    : { text: "No entries." });
  await db.$executeRawUnsafe("CREATE TRIGGER reject_report BEFORE UPDATE OF report ON subagent_runs BEGIN SELECT RAISE(ABORT, 'Refused'); END");
  t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_report"); });
  const child = await subagents.startSubagent({ ...brief, background: false, chatId: chat.id,
    parentToolCallId: "review", userText: [], modelRef: CHAT_MODEL_REF });
  const outcome = await child.outcome;
  assert.equal(outcome.error, "persistence-error");
  assert.equal(outcome.toolCalls, 1);
  const stored = await subagents.readSubagent(chat.id, child.id);
  assert.equal(stored?.status, "failed");
  assert.equal(stored?.toolCalls, outcome.toolCalls);
});

test("list and detail report completed calls while a child keeps using the same tool", async t => {
  const { getToolDescriptor } = await import("@/tools/builtins");
  const check = getToolDescriptor("checkSubagents")!;
  const chat = await createChat({ title: "Multiple sources" });
  const counts: number[][] = [];
  let id: string;
  const started = gate();
  script(t, [], async index => {
    await started.wait();
    if (index) {
      const read = (input: object) => check.execute({ workspaceId: "local", trigger: "auto", input, chatId: chat.id });
      const [list, detail] = await Promise.all([read({}), read({ id })]);
      counts.push([list.subagents[0].toolCalls, detail.toolCalls]);
    }
    return index < 4 ? { tool: { name: "searchKnowledge", input: { query: "review " + index } } }
      : { text: "Reviewed." };
  });
  const child = await subagents.startSubagent({ ...brief, background: false, chatId: chat.id,
    parentToolCallId: "review", userText: ["Find reviews"], modelRef: CHAT_MODEL_REF });
  id = child.id;
  started.open();
  assert.equal((await child.outcome).toolCalls, 4);
  assert.deepEqual(counts, [[1, 1], [2, 2], [3, 3], [4, 4]]);
  assert.equal((await subagents.readSubagent(chat.id, id))?.toolCalls, 4);
});

for (const source of ["instruction", "background report"]) {
  test(`a new ${source} supersedes a pending final-only step, then repetition tracking resumes`, async t => {
    const { currentTurn } = await import("@/lib/models/call-slots");
    const chat = await createChat({ title: "Reconsider the evidence" });
    const tool = { name: "searchKnowledge", input: { query: "shipment" } };
    const change = "Check inventory records too.";
    const seen = script(t, Array.from({ length: 8 }, (_, i) => ({
      tool, before: i !== 3 ? undefined : async () => {
        if (source === "instruction") {
          const steering = currentTurn()!.steering!;
          assert.ok(steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: change }));
        } else {
          await db.subagentRun.create({ data: { id: "sa_inventory", chatId: chat.id, title: "Inventory", toolCallId: "stock",
            task: "Check stock", background: true, report: change, status: "done", finishedAt: new Date() } });
        }
      },
    })), () => assert.fail("no delegation"));
    await ask(chat.id, "Where is the shipment?");
    assert.match(seen.parent[3].prompt, /Change approach/);
    assert.match(seen.parent[4].prompt, /Check inventory records too/);
    assert.doesNotMatch(seen.parent[4].prompt, /Change approach|Finish now/);
    assert.ok(seen.parent[4].tools.includes("searchKnowledge"));
    assert.match(seen.parent[7].prompt, /Change approach/);
    assert.match(seen.parent[8].prompt, /Finish now/);
    assert.deepEqual(seen.parent[8].tools, []);
  });
}

test("one model slot serves a parent and two same-step sub-agents and charges their calls to the same turn", { timeout: 8_000 }, async t => {
  const { slotUsage } = await import("@/lib/models/call-slots");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  const settings = await getModelPreferences();
  settings.callLimits.maxConcurrent = 1;
  await saveModelPreferences(settings);
  accountCalls();
  const chat = await createChat({ title: "Shared slot" });
  const tools = ["First", "Second"].map(title => ({ name: "runSubagent", input: { ...brief, title } }));
  const observed: ReturnType<typeof slotUsage>[] = [];
  script(t, [{ tools }, { text: "Both done." }], async call => {
    // Keep the first request in flight until its sibling queues, without
    // requiring the sibling to enter the provider while the slot is held.
    if (call === 0 && !slotUsage().waiting) {
      const queued = gate();
      t.after(liveTurns.onTurnEvent(event => {
        if (event.type === "turn-queued" && event.chatId === chat.id) queued.open();
      }));
      await queued.wait();
    }
    observed.push(slotUsage());
    return { text: `Report ${call}` };
  });
  await ask(chat.id, "Do both.");
  await compactionsSettled();
  assert.deepEqual(observed, [{ inUse: 1, waiting: 1 }, { inUse: 1, waiting: 0 }]);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  assert.deepEqual((await subagentOutputs(chat.id)).map(output => output.status), ["done", "done"]);
  const totals = await db.turnUsage.findFirstOrThrow({ where: { chatId: chat.id } });
  const calls = await db.modelRequest.findMany({ where: { usageId: totals.id, status: "success" }, select: { source: true } });
  assert.deepEqual(calls.map(call => call.source).sort(), ["agent", "agent", "chat", "chat"]);
  assert.equal(totals.calls, 4);
  assert.equal(totals.providerUsd, 0.004);
});

test("stopping the turn stops a sub-agent, and a provider failure is reported rather than thrown", async t => {
  const controller = new AbortController();
  script(t, [], async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
  const chat = await createChat({ title: "Stopped" });
  await assert.rejects(runTaskAgent({ task: "Anything", chatId: chat.id, modelRef: CHAT_MODEL_REF, signal: controller.signal, parentToolCallId: "parent", userText: [] }));
  t.mock.restoreAll();
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  script(t, [], () => { throw new Error("Upstream is down"); });
  const failed = await runTaskAgent({ task: "Anything", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent", userText: [] });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /Upstream is down/);
});

test("an internal sub-agent runs on its own model, falls back once to the main one, and shares one deadline", async () => {
  const other = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences({ ...(await getModelPreferences()), auxiliary: other });
  const tried: string[] = [];
  const value = await runInternalAgent(CHAT_MODEL_REF, async modelRef => {
    tried.push(modelRef.modelId);
    if (tried.length === 1) throw new Error("first model failed");
    return "ok";
  });
  assert.equal(value, "ok");
  assert.deepEqual(tried, [other.modelId, CHAT_MODEL_REF.modelId]);
  await assert.rejects(runInternalAgent(CHAT_MODEL_REF, (_model, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("timed out")))), { timeoutMs: 50 }), /time for this call ran out/, "the fallback gets no fresh deadline");
  await assert.rejects(runInternalAgent(CHAT_MODEL_REF, async () => { throw new Error("no fallback here"); }, { fallback: () => false }), /no fallback here/);
});

test("in the execution record, a sub-agent's own calls sit inside the call that started it, in the order they ran", async () => {
  const { executionCalls } = await import("@/features/chat/execution-calls");
  const step = (position: number, toolName: string, toolCallId: string, parentToolCallId?: string) => ({ id: `step-${position}`, position, kind: "tool", toolName, toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}), state: "done" as const, output: null, errorCode: null, startedAt: "2031-01-01T00:00:00.000Z", finishedAt: null });
  const run = { id: "run", chatId: null, goal: "", status: "succeeded" as const, stopReason: null, startedAt: "2031-01-01T00:00:00.000Z", finishedAt: null, budget: { maxSteps: null, maxFailures: null, deadlineMs: null, maxCostUsd: null, spentCostUsd: 0 },
    steps: [step(1, "searchKnowledge", "own"), step(2, "runSubagent", "parent"), step(3, "readWebPage", "inner-1", "parent"), step(4, "saveKnowledgeEntry", "inner-2", "parent")] };
  const calls = executionCalls(run);
  assert.deepEqual(calls.map(call => call.step?.toolName), ["runSubagent", "searchKnowledge"], "newest first, as before, with the inner calls out of the list");
  assert.deepEqual(calls[0].children?.map(call => call.step?.toolName), ["readWebPage", "saveKnowledgeEntry"]);
});

test("a sub-agent's command in a turn someone can stop has no unattended time limit; in a scheduled task it does", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createGrant } = await import("@/lib/local-files/grants");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-subagent-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grant = await createGrant({ path: root });
  const command = process.platform === "win32" ? "[Console]::WriteLine('ready')" : "printf 'ready\n'";
  const seenResults: string[] = [];
  for (const unattended of [false, true]) {
    script(t, [], (call, options) => {
      if (call === 0) return { tool: { name: "runTerminalCommand", input: { grantId: grant.id, command } } };
      seenResults.push(JSON.stringify(options.prompt));
      return { text: "Ran it." };
    });
    const chat = await db.chat.create({ data: { title: "Sub-agent command", workspaceGrantId: grant.id, approvalRule: "full" } });
    const result = await runTaskAgent({ task: "Run the check.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: `parent-${unattended}`, userText: ["Run the check."], unattended, access: "inherit" });
    assert.equal(result.status, "done");
    assert.deepEqual(result.notRun, [], "full access runs the command");
    t.mock.restoreAll();
    for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  }
  assert.match(seenResults[0], /ready/);
  assert.ok(!seenResults[0].includes("timeoutSeconds"), "no time limit was put on the attended command");
  assert.ok(seenResults[1].includes("timeoutSeconds"), "a scheduled task's command gets the unattended limit");
});

test("a sub-agent's summaries draw on the turn's compaction allowance", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createGrant } = await import("@/lib/local-files/grants");
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-subagent-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grant = await createGrant({ path: root });
  // A small window, and commands that print a lot: the sub-agent has to fold its earlier work. Planned from
  // the window itself, not from a scale earlier tests' mocked usage left behind.
  await db.modelContextCalibration.deleteMany({});
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, contextLimits: { ...preferences.contextLimits, [`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`]: { contextLength: 16000, maxOutputTokens: 1000 } } });
  const command = process.platform === "win32" ? "[Console]::WriteLine('evidence ' * 4000)" : "printf 'evidence %.0s' $(seq 4000)";
  script(t, [], call => call < 20 ? { tool: { name: "runTerminalCommand", input: { grantId: grant.id, command } } } : { text: "Looked at everything." });
  const chat = await db.chat.create({ data: { title: "Sub-agent folding", workspaceGrantId: grant.id, approvalRule: "full" } });
  const allowance = createCompactionAllowance(2);
  // The delegated workload uses the terminal. Leave room for its actual steps
  // in the small window by offering the relevant template tools.
  const folded = await runTaskAgent({ task: "Check the output six times.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent-fold", userText: ["Check it."], toolIds: ["runTerminalCommand"], compactionAllowance: allowance, access: "inherit" });
  assert.ok(folded.status === "done" || /压缩|compact/i.test(folded.error ?? ""), folded.error);
  assert.ok(allowance.remaining < 2, `the sub-agent's folds were counted against the turn (${allowance.remaining} left)`);
});

test("the checklist stays the main assistant's: handing off says to keep it current, and parallel work is one step", async () => {
  const { getToolDescriptor } = await import("@/tools/builtins");
  const subagent = getToolDescriptor("runSubagent")!.modelDescription;
  assert.match(subagent, /cannot see or update your checklist/);
  assert.match(subagent, /mark the step in_progress before handing it off, and update the checklist as soon as the report comes back/);
  // As Claude Code tells its main agent: the report is not the user's to read, and a brief says whether to change anything.
  assert.match(subagent, /The report comes back to you, not to the user[^.]*: tell the user what it found or did in your answer/);
  assert.match(subagent, /whether it should change anything \(edit files, run commands that change things\) or only look and report/);
  const plan = getToolDescriptor("updatePlan")!.modelDescription;
  assert.match(plan, /Work you hand to several sub-agents at once is one step/);
  assert.match(plan, /sub-agents cannot update the checklist/);
});

// --- background sub-agents ----------------------------------------------------





const background = { ...brief, title: "Look in the background", background: true };

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 8_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
const ended = (id: string) => until(async () => { const row = await db.subagentRun.findUnique({ where: { id } }); return row && row.status !== "running" ? row : null; }, `sub-agent ${id} to end`);
const aborted = () => Object.assign(new Error("aborted"), { name: "AbortError" });
/** Waits until the signal stops it. */
const blocked = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(aborted()), { once: true }));
/** A gate the sub-agent waits at, until the test opens it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, wait: () => opened };
}
function quiet(t: TestContext) {
  t.mock.restoreAll();
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
}

test("a follow-up sees this agent's earlier briefs, reports and activity, but new approvals govern its actions", async t => {
  const chat = await createChat({ title: "Follow-up" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "full" } });
  const write = (value: string) => ({ tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value } } });
  script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }], n => n ? { text: "The travel desk books the hotel." } : write("Original details only in the tool call"));
  await ask(chat.id, "Look into the policy. Parent-only wording.");
  const [original] = await subagents.listSubagents(chat.id);
  assert.equal(original.status, "done");
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  quiet(t);
  const next = { previousId: original.id, title: "Verify", task: "Check the exceptions and update." };
  const seen = script(t, [{ tool: { name: "runSubagent", input: { ...next, access: "inherit" } } }], n => n ? { text: "No exceptions found." } : write("Unapproved revision"));
  await ask(chat.id, "Follow up on the earlier task.");
  const [first, second] = await subagents.listSubagents(chat.id);
  assert.equal(second.previousId, original.id);
  assert.equal(second.status, "done");
  assert.equal(second.notRun.length, 1);
  assert.equal(first.report, original.report);
  assert.equal((await db.memory.findFirstOrThrow({ where: { key: "Travel policy" } })).value, "Original details only in the tool call");
  assert.match(seen.subagent[0].prompt, /Find the travel policy.*travel desk books the hotel.*saveKnowledgeEntry.*Check the exceptions/);
  assert.doesNotMatch(seen.subagent[0].prompt, /Parent-only wording|Original details only/);
  quiet(t);
  const third = script(t, [{ tool: { name: "runSubagent", input: { ...next, task: "Summarize both earlier findings.", previousId: second.id } } }], () => ({ text: "Summary." }));
  await ask(chat.id, "Ask for a summary.");
  assert.match(third.subagent[0].prompt, /travel desk books the hotel.*No exceptions found.*Summarize both earlier findings/);
  assert.ok(!third.subagent[0].tools.includes("saveKnowledgeEntry"), "a follow-up does not inherit the previous delegation's write access");
  assert.doesNotMatch(third.subagent[0].prompt, /Unapproved revision/);
});

test("continuations recheck ownership and scope, refuse stale forks and recover after interruption", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-follow-up-")));
  const grant = await createGrant({ path: root });
  try {
    const { id: chatId } = await db.chat.create({ data: { title: "Scoped", workspaceGrantId: grant.id } });
    const other = await createChat({ title: "Other conversation" });
    const params = { chatId, ...brief, background: false, parentToolCallId: "starter", modelRef: CHAT_MODEL_REF, userText: [], documentCollections: ["alpha", "beta"] };
    const seen = script(t, [], () => ({ text: "Report for this conversation." }));
    const first = await subagents.startSubagent(params);
    assert.equal((await first.outcome).status, "done");
    const resume = { ...params, task: "Follow up.", previousId: first.id, parentToolCallId: "follow" };
    await assert.rejects(subagents.startSubagent({ ...resume, chatId: other.id }), { code: "NOT_FOUND" });
    await assert.rejects(subagents.startSubagent({ ...resume, documentCollections: ["alpha"] }), { code: "CONFLICT" });
    await assert.rejects(subagents.startSubagent({ ...resume, unattended: true }), { code: "CONFLICT" });
    await db.subagentRun.create({ data: { id: "sa_incomplete", chatId, previousId: first.id, title: "Interrupted", task: "Interrupted", toolCallId: "old" } });
    await assert.rejects(subagents.startSubagent({ ...resume, previousId: "sa_incomplete" }), { code: "CONFLICT" });
    const both = await Promise.allSettled([0, 1].map(i => subagents.startSubagent({ ...resume, parentToolCallId: "continue-" + i,
      toolIds: ["readProjectFile"], documentCollections: ["beta", "alpha"] })));
    const ok = both.find(r => r.status === "fulfilled");
    assert.ok(ok);
    assert.equal((await ok.value.outcome).status, "done");
    assert.equal(both.find(r => r.status === "rejected")?.reason.code, "CONFLICT");
    assert.ok(!seen.subagent[1].tools.includes("editProjectFile"));
    await assert.rejects(subagents.startSubagent(resume), { code: "CONFLICT" });
    await revokeGrant(grant.id);
    await assert.rejects(subagents.startSubagent({ ...resume, previousId: ok.value.id }), { code: "CONFLICT" });
    assert.equal(seen.subagent.length, 2);
    await db.chat.delete({ where: { id: chatId } });
    assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
  } finally {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-follow-up-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

test("follow-up history is bounded, marks omissions and rejects legacy reports and stopped runs", async () => {
  const { subagentScope, subagentHistory } = await import("@/lib/agents/subagent-history");
  const { id: chatId } = await createChat({ title: "Long thread" });
  const { scopeHash } = await subagentScope({ chatId });
  const data = { chatId, title: "Repeated review", task: "Read", toolCallId: "recorded", status: "done", report: "Done." };
  await db.subagentRun.create({ data: { ...data, id: "legacy" } });
  await db.subagentRun.create({ data: { ...data, id: "stopped", scopeHash, status: "stopped" } });
  for (const id of ["legacy", "stopped"]) await assert.rejects(subagentHistory(chatId, id, scopeHash), { code: "CONFLICT" });
  for (let i = 0; i < 10; i++) await db.subagentRun.create({ data: {
    ...data, scopeHash, id: "run" + i, previousId: i ? "run" + (i - 1) : null, task: "Brief " + i,
    report: i === 9 ? "😀".repeat(30_000) + "End of latest report." : data.report,
  } });
  const history = await subagentHistory(chatId, "run9", scopeHash);
  const text = history.map(m => m.content).join("");
  assert.equal(history.length, 16);
  assert.ok(text.length <= 24_000);
  assert.match(text, /Older sub-agent turns omitted/);
  assert.doesNotMatch(text, /Brief 0|Brief 1|[\uD800-\uDFFF]/u);
  assert.match(text, /excerpt omitted/);
  assert.match(text, /End of latest report/);
});

test("a background sub-agent hands back its id at once, the turn goes on, and its report joins the turn's next step", async t => {
  const done = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    // The turn carries on while it runs; the next step waits here until it has ended.
    { tool: { name: "checkSubagents", input: {} }, before: () => done },
    { text: "It found the travel desk rule." },
  ], () => ({ text: "Hotels go through the travel desk." }));
  const chat = await createChat({ title: "Background" });
  await ask(chat.id, "Have a sub-agent look into the policy while you go on.");
  const [output] = await subagentOutputs(chat.id) as unknown as Array<{ id: string; status: string; background: boolean }>;
  assert.equal(output.status, "running", "the call answered at once, before the work was done");
  assert.equal(output.background, true);
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA, not a message from the user/);
  assert.match(seen.parent[2].prompt, /Hotels go through the travel desk/);
  const row = await db.subagentRun.findUniqueOrThrow({ where: { id: output.id } });
  assert.deepEqual([row.status, row.delivered, row.background], ["done", true, true]);
  // Taken by that step, it does not wake the conversation again.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 1);
});

test("a report that arrives after the turn has ended wakes the conversation with an automatic notice", async t => {
  accountCalls();
  continuation.watchSubagentReports();
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started it; I will tell you." }, { text: "Here is what it found." }], async () => { await hold.wait(); return { text: "Hotels go through the travel desk." }; });
  const chat = await createChat({ title: "Woken" });
  await ask(chat.id, "Look into it in the background.");
  const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
  try { await assert.rejects(exclusiveDataOperation(async () => {}), /子代理/); }
  finally { hold.open(); }
  const notice = await until(async () => {
    const rows = await db.message.findMany({ where: { chatId: chat.id, role: "user" }, orderBy: { createdAt: "asc" } });
    return rows.length === 2 ? rows[1] : null;
  }, "the woken turn's message");
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice, { kind: "subagents", titles: ["Look in the background"] }, "it is RiA's notice, not the user's message");
  await until(async () => !liveTurns.isTurnLive(chat.id) && await db.message.count({ where: { chatId: chat.id, role: "assistant" } }) === 2, "the woken turn to answer");
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA[\s\S]*Hotels go through the travel desk/);
  const runs = await db.agentRun.findMany({ where: { chatId: chat.id }, orderBy: { startedAt: "asc" } });
  const totals = await Promise.all(runs.map(run => db.turnUsage.findUniqueOrThrow({ where: { id: run.id } })));
  assert.deepEqual(totals.map(row => [row.calls, row.providerUsd]), [[3, 0.002], [1, 0]]);

});

test("a sub-agent can be stopped from its card and survives a later turn's stop", async t => {
  continuation.watchSubagentReports();
  script(t, [{ tools: [{ name: "runSubagent", input: { ...background, title: "One" } }, { name: "runSubagent", input: { ...background, title: "Two" } }] }, { text: "Both started." }],
    async (_call, options) => blocked((options as { abortSignal?: AbortSignal }).abortSignal));
  const chat = await createChat({ title: "Stops" });
  await ask(chat.id, "Start two in the background.");
  const [one, two] = await db.subagentRun.findMany({ where: { chatId: chat.id }, orderBy: { title: "asc" } });
  assert.equal(subagents.stopSubagent("another-chat", one.id), false, "only its own conversation can stop it");
  assert.equal(subagents.stopSubagent(chat.id, one.id), true);
  assert.equal((await ended(one.id)).status, "stopped");
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: two.id } })).status, "running");
  // The other one belongs to an earlier turn and still has its own stop.
  quiet(t);
  let answering = false;
  script(t, [{ text: "never", before: signal => { answering = true; return blocked(signal); } }], () => ({ text: "unused" }));
  const asking = ask(chat.id, "Something else meanwhile.").catch(() => {});
  await until(async () => answering, "the second turn to start answering");
  liveTurns.stopTurn(chat.id);
  await asking;
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: two.id } })).status, "running");
  assert.equal(subagents.stopSubagent(chat.id, two.id), true);
  assert.equal((await ended(two.id)).status, "stopped");
  // Stopped ones wake nothing.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 2);
});

test("one still marked running after a restart reads as interrupted, and is told at the next chance", async () => {
  const chat = await createChat({ title: "Restarted" });
  await db.subagentRun.create({ data: { id: "sa_00000000beef", chatId: chat.id, toolCallId: "call-old", title: "Before the restart", task: "Anything", background: true } });
  const [view] = await subagents.listSubagents(chat.id);
  assert.equal(view.status, "interrupted");
  assert.equal(await subagents.hasReportToContinue(chat.id), false, "an interrupted one does not wake the conversation");
  const pending = await subagents.pendingSubagentReports(chat.id);
  assert.match(pending.text, /Before the restart \(sa_00000000beef\): was cut off when RiA restarted/);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, pending.ids, "still waiting until what carries it is saved");
  await subagents.settleHeldSubagentReports(pending.ids);
  assert.equal((await subagents.pendingSubagentReports(chat.id)).text, "", "told once");
});

const approvalPending = async (chatId: string) => (await import("@/lib/chat/unattended")).awaitsApproval(chatId);

const userRows = (chatId: string) => db.message.findMany({ where: { chatId, role: "user" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const idle = (chatId: string) => until(async () => !liveTurns.isTurnLive(chatId), "the conversation to be idle");

test("a background report arriving after an approval waits without repeatedly waking the conversation", { timeout: 5000 }, async t => {
  continuation.watchSubagentReports();
  const finish = gate();
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    { tool: { name: "saveKnowledgeEntry", input: { key: "Policy", value: "Ask the travel desk" } } },
    { text: "The travel desk handles it." },
  ], async () => { await finish.wait(); return { text: "The desk handles the booking." }; });
  const chat = await createChat({ title: "Approval before report" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  await ask(chat.id, "Work in the background and ask before saving the policy.");
  assert.equal(await approvalPending(chat.id), true);
  const finished = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  finish.open();
  await finished;
  assert.equal(await continuation.settleSubagentWork(chat.id, AbortSignal.timeout(1500)), null);
  assert.equal(seen.parent.length, 2);
  assert.equal((await userRows(chat.id)).length, 1);
  assert.equal(await subagents.hasReportToContinue(chat.id), true);
});

test("a report taken by a step before an approval is asked for waits with it, and goes once when the approval is declined", async t => {
  continuation.watchSubagentReports();
  const done = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    // This step waits for the report, which joins the next one; that one asks for an approval.
    { tool: { name: "checkSubagents", input: {} }, before: () => done },
    { tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value: "Hotels are booked through the travel desk." } } },
    { text: "The sub-agent found the travel desk rule." },
  ], () => ({ text: "Hotels go through the travel desk." }));
  const chat = await createChat({ title: "Approval in between" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  await ask(chat.id, "Look into it in the background and save what you find.");
  assert.match(seen.parent[2].prompt, /Hotels go through the travel desk/);
  assert.equal(await approvalPending(chat.id), true);
  const [row] = await db.subagentRun.findMany({ where: { chatId: chat.id } });
  assert.equal(row.delivered, false, "a turn that stops for an approval has not handed it over");
  // Nothing wakes the conversation while it waits for the user.
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await userRows(chat.id)).length, 1);

  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const declined = await declineRoute.POST(new NextRequest(`http://localhost/api/conversations/${chat.id}/messages/${answer.id}/decline`, {
    method: "POST", headers: { host: "localhost", cookie: localAccessCookie() },
  }), { params: Promise.resolve({ id: chat.id, messageId: answer.id }) });
  assert.equal(declined.status, 200, await declined.clone().text());
  const notice = await until(async () => (await userRows(chat.id))[1], "the turn woken once the approval was declined");
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice, { kind: "subagents", titles: ["Look in the background"] });
  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: row.id } })).delivered, true);
  assert.equal((await userRows(chat.id)).length, 2, "given once");
  assert.match(seen.parent[3].prompt, /Hotels go through the travel desk/);
});

test("a woken turn whose notice cannot be saved leaves the report for the next chance, where it goes once", async t => {
  accountCalls();
  continuation.watchSubagentReports();
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started it." }, { text: "Here is what it found." }], async () => { await hold.wait(); return { text: "Hotels go through the travel desk." }; });
  const chat = await createChat({ title: "Save fails" });
  await ask(chat.id, "Look into it in the background.");
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_delivery" BEFORE UPDATE OF "delivered" ON "subagent_runs" BEGIN SELECT RAISE(ABORT, 'refused for the test'); END`);
  try {
    hold.open();
    const [row] = await db.subagentRun.findMany({ where: { chatId: chat.id } });
    await ended(row.id);
    assert.equal((await continuation.settleSubagentWork(chat.id, new AbortController().signal))?.status, "failed");
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_delivery"`); }
  assert.equal((await userRows(chat.id)).length, 1, "no notice was saved");
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, false);

  // The user's next message is the next chance: its step takes the report, and nothing else wakes for it.
  await ask(chat.id, "Anything back yet?");
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA[\s\S]*Hotels go through the travel desk/);
  const runs = await db.agentRun.findMany({ where: { chatId: chat.id }, orderBy: { startedAt: "asc" } });
  const totals = await Promise.all(runs.map(run => db.turnUsage.findUniqueOrThrow({ where: { id: run.id } })));
  assert.deepEqual(totals.map(row => [row.calls, row.providerUsd]), [[3, 0.002], [1, 0]]);

  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, true);
  assert.equal((await userRows(chat.id)).length, 2, "no woken notice besides");
});

test("a task settles when a receipt replay releases the only remaining turn reservation", async t => {
  const chat = await createChat({ title: "Settling after a receipt replay" });
  const seen = script(t, [], () => ({}));
  const release = gate();
  const cancel = new AbortController();
  let complete = false;
  const replay = liveTurns.holdTurn(chat.id, async () => {
    await release.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "saved-message", "test-model");
  }, { source: "chat", requestMessageId: "saved-message" });
  const settlement = continuation.settleSubagentWork(chat.id, cancel.signal).then(outcome => {
    complete = true;
    return outcome;
  });
  try {
    assert.equal(liveTurns.isTurnLive(chat.id), true);
    assert.equal(complete, false);
    release.open();
    assert.match(await (await replay).text(), /data-submission-saved/);
    assert.equal(liveTurns.isTurnLive(chat.id), false);
    await until(async () => complete, "the task to settle after receipt replay");
    assert.equal(await settlement, null);
    assert.equal(seen.parent.length, 0);
  } finally {
    release.open();
    cancel.abort();
    await settlement;
  }
});

test("a report that comes due during a receipt replay wakes the conversation when the reservation ends", async t => {
  const chat = await createChat({ title: "Background report" });
  await db.subagentRun.create({ data: {
    id: "report-during-replay", chatId: chat.id, toolCallId: "report-call",
    title: "Background check", report: "The background check is complete.", task: "Run the background check.",
    background: true, status: "done", finishedAt: new Date(),
  } });
  const seen = script(t, [{ text: "Here is the background finding." }], () => ({}));
  const release = gate();
  const replay = liveTurns.holdTurn(chat.id, async () => {
    await release.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "old-message", "test-model");
  }, { source: "chat", requestMessageId: "old-message" });
  try {
    continuation.wakeForSubagentReports(chat.id);
    assert.equal(seen.parent.length, 0);
  } finally { release.open(); }
  assert.match(await (await replay).text(), /data-submission-saved/);
  await until(async () => (await userRows(chat.id)).length === 1, "the report to arrive after receipt replay");
  await idle(chat.id);
  assert.equal(seen.parent.length, 1);
  assert.match(seen.parent[0].prompt, /The background check is complete\./);
});

test("deleting a selected report's launch still delivers the rest of that batch", async t => {
  const { DELETE } = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const chat = await createChat({ title: "Background reports" });
  const launch = await db.message.create({ data: {
    chatId: chat.id, role: "assistant", status: "success",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Started the first check.", tools: [{
      toolName: "runSubagent", toolCallId: "retired-launch", state: "output-available",
      output: { id: "report-retired", status: "running", background: true },
    }] }),
  } });
  for (const [id, title, report] of [
    ["report-retired", "Retired", "A retired finding."],
    ["report-remaining", "Remaining", "The other finding."],
  ]) {
    await db.subagentRun.create({ data: {
      id, chatId: chat.id, toolCallId: id === "report-retired" ? "retired-launch" : "other-launch",
      title, report, task: title, background: true, status: "done", finishedAt: new Date(),
    } });
  }

  const seen = script(t, [{ text: "Here is the remaining result." }], () => ({}));
  const releaseSelection = gate();
  let selected = false;
  const findTask = db.scheduledJob.findFirst;
  // Prisma resolves delegate methods through a proxy instead of a value descriptor.
  assert.ok(Reflect.set(db.scheduledJob, "findFirst", async (...args: Parameters<typeof findTask>) => {
    if (!selected) {
      selected = true;
      await releaseSelection.wait();
    }
    return findTask(...args);
  }));
  t.after(() => { Reflect.set(db.scheduledJob, "findFirst", findTask); });

  continuation.wakeForSubagentReports(chat.id);
  try {
    // The wake looks up the task after selecting reports and before it saves the notice.
    await until(async () => selected, "the wake to select its reports");
    const url = `http://localhost/api/conversations/${chat.id}/messages/${launch.id}`;
    const response = await DELETE(new NextRequest(url, { method: "DELETE", headers: { cookie: localAccessCookie() } }),
      { params: Promise.resolve({ id: chat.id, messageId: launch.id }) });
    assert.equal(response.status, 200);
  } finally { releaseSelection.open(); }

  await until(async () => (await userRows(chat.id)).length === 1, "the remaining report to arrive without another wake request");
  await idle(chat.id);
  assert.equal(seen.parent.length, 1);
  assert.match(seen.parent[0].prompt, /The other finding\./);
  assert.doesNotMatch(seen.parent[0].prompt, /A retired finding\./);
  const [notice] = await userRows(chat.id);
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice?.titles, ["Remaining"]);
  assert.ok((await db.subagentRun.findMany({ where: { chatId: chat.id } })).every(row => row.delivered));
});

test("reports that end one after another each wake once, and two readers never both hand over the same report", async t => {
  continuation.watchSubagentReports();
  const first = gate(), second = gate();
  const seen = script(t, [
    { tools: [{ name: "runSubagent", input: { ...background, title: "First", task: "Check the first policy." } }, { name: "runSubagent", input: { ...background, title: "Second", task: "Check the second policy." } }] },
    { text: "Both started." }, { text: "The first is back." }, { text: "The second is back." },
  ], async (_call, options) => {
    if (JSON.stringify(options.prompt).includes("first policy")) { await first.wait(); return { text: "First report." }; }
    await second.wait(); return { text: "Second report." };
  });
  const chat = await createChat({ title: "One after another" });
  await ask(chat.id, "Check both in the background.");
  first.open();
  await until(async () => (await userRows(chat.id)).length === 2, "the first woken turn");
  await idle(chat.id);
  second.open();
  await until(async () => (await userRows(chat.id)).length === 3, "the second woken turn");
  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  const notices = (await userRows(chat.id)).slice(1).map(row => decodePersistedUserMessage(row.content)?.notice?.titles);
  assert.deepEqual(notices, [["First"], ["Second"]]);
  assert.ok(!seen.parent[2].prompt.includes("Second report."));
  assert.match(seen.parent[3].prompt, /Second report\./);
  assert.ok((await db.subagentRun.findMany({ where: { chatId: chat.id } })).every(row => row.delivered));

  // Two readers holding the same report: the second to save is refused, and nothing it would save stands.
  await db.subagentRun.create({ data: { id: "sa_0000000000aa", chatId: chat.id, toolCallId: "call-x", title: "Raced", task: "Anything", background: true, status: "done", report: "Raced report.", finishedAt: new Date() } });
  const held = await subagents.pendingSubagentReports(chat.id);
  assert.deepEqual(held.ids, ["sa_0000000000aa"]);
  const results = await Promise.allSettled([0, 1].map(() => db.$transaction(tx => subagents.deliverSubagentReports(tx, held.ids))));
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.ok(results.some(result => result.status === "rejected" && result.reason instanceof subagents.ReportsAlreadyDelivered));
});

test("a manual task's delayed report keeps foreground billing and unattended tools", async t => {
  accountCalls();
  const chat = await createChat({ title: "Manual task" });
  await db.scheduledJob.create({ data: { kind: "prompt", title: "Task", prompt: "Read", timeZone: "UTC", chatId: chat.id } });
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, callLimits: { ...prefs.callLimits, backgroundMaxEstimatedUsd: 0.01 } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Report read." }],
    async () => { await hold.wait(); return { text: "Finished." }; });
  const { runUnattendedTurn } = await import("@/lib/chat/unattended");
  const signal = new AbortController().signal;
  try {
    assert.equal((await runUnattendedTurn({ chatId: chat.id, text: "Read", signal, callSource: "chat" })).status, "succeeded");
    assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).scheduled, false);
  } finally { hold.open(); }
  await continuation.settleSubagentWork(chat.id, signal);
  assert.equal(seen.parent.length, 3);
  assert.ok(!seen.parent[2].tools.includes("askUser"));
  const stages = await db.turnUsage.findMany({ where: { chatId: chat.id } });
  const rows = await db.modelRequest.findMany({ where: { usageId: { in: stages.map(stage => stage.id) } } });
  assert.deepEqual(rows.map(row => row.source).sort(), ["agent", "chat", "chat", "chat"]);
});

test("mixed reports retain automatic spending limits even after the task is removed", async t => {
  accountCalls();
  const chat = await createChat({ title: "Mixed" });
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, callLimits: { ...prefs.callLimits, backgroundMaxEstimatedUsd: 0.01 } });
  for (const scheduled of [false, true]) {
    await db.subagentRun.create({ data: { id: "mixed-" + scheduled, chatId: chat.id, toolCallId: "launch-" + scheduled,
      title: "Report", task: "Read", background: true, status: "done", scheduled, report: "Done", finishedAt: new Date() } });
  }
  assert.equal((await subagents.pendingSubagentReports(chat.id)).scheduled, true);
  const outcome = await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal(outcome?.status, "failed");
  assert.equal(outcome?.errorCode, "BACKGROUND_LIMIT");
});

test("a task's run waits for its background sub-agents and the turns their reports wake", async t => {
  const hold = gate();
  script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Report read." }], async () => { await hold.wait(); return { text: "Finished the check." }; });
  const chat = await createChat({ title: "Task conversation" });
  await ask(chat.id, "Run the check in the background.");
  let settled = false;
  const waiting = continuation.settleSubagentWork(chat.id, new AbortController().signal).then(outcome => { settled = true; return outcome; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(settled, false, "not done while the sub-agent runs");
  hold.open();
  assert.deepEqual(await waiting, { status: "succeeded", delivery: "reported", reason: undefined });
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "assistant" } }), 2, "the woken turn answered before the run counted as done");
});

test("stopping an invocation after its reply cancels its child and leaves a manual turn running", async t => {
  const { startTaskNow, stopTask } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Manual turn during background work" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }],
    async (_call, options) => blocked((options as { abortSignal?: AbortSignal }).abortSignal));
  const started = await startTaskNow(job.id);
  await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply");
  const gateManual = gate();
  let manualSignal!: AbortSignal;
  const manual = liveTurns.holdTurn(chat.id, async signal => {
    manualSignal = signal;
    await gateManual.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "manual-receipt");
  }, { source: "chat" });
  try {
    assert.equal(stopTask(job.id, started.task.runId), true);
    assert.equal(stopTask(job.id, started.task.runId), true);
    const outcome = await started.finished;
    assert.equal(outcome.error, "ABORTED");
    assert.equal(manualSignal.aborted, false);
    assert.equal(liveTurns.isTurnLive(chat.id), true);
    assert.equal((await subagents.listSubagents(chat.id))[0].status, "stopped");
    assert.equal(seen.parent.length, 2);
  } finally { gateManual.open(); await (await manual).text(); }
});

test("a task's delayed report is delivered once to its own invocation and keeps its billing source", async t => {
  accountCalls();
  const { startTaskNow } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Delayed task report" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Reviewed the report." }],
    async () => { await hold.wait(); return { text: "The travel desk handles it." }; });
  const started = await startTaskNow(job.id);
  try { await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply"); }
  finally { hold.open(); }
  const outcome = await started.finished;
  assert.equal(outcome.status, "succeeded");
  assert.equal(seen.parent.length, 3);
  assert.match(seen.parent[2].prompt, /The travel desk handles it/);
  assert.equal((await userRows(chat.id)).length, 2);
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, true);
  const stages = await db.turnUsage.findMany({ where: { chatId: chat.id } });
  const rows = await db.modelRequest.findMany({ where: { usageId: { in: stages.map(stage => stage.id) } } });
  assert.deepEqual(rows.map(row => row.source).sort(), ["agent", "chat", "chat", "chat"]);
});

test("a manual turn cannot read or claim a task report waiting to be delivered, and cancelling retires its wake", async t => {
  const { startTaskNow, stopTask } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Report ownership" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }],
    async () => { await hold.wait(); return { text: "Pending report." }; });
  const started = await startTaskNow(job.id);
  await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply");
  const child = await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } });
  const reading = await liveTurns.holdTurn(chat.id, async signal => {
    hold.open();
    await ended(child.id);
    assert.equal(await subagents.readSubagent(chat.id, child.id), null);
    assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
    await subagents.settleHeldSubagentReports([child.id]);
    assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, false);
    assert.equal(stopTask(job.id, started.task.runId), true);
    assert.equal((await started.finished).error, "ABORTED");
    assert.equal(signal.aborted, false);
    return liveTurns.replaySubmissionReceipt(chat.id, "manual-receipt");
  }, { source: "chat" });
  await reading.text();
  assert.equal(await subagents.hasReportToContinue(chat.id), false);
  assert.equal((await subagents.readSubagent(chat.id, child.id))?.report, "Pending report.");
  assert.equal(seen.parent.length, 2);
});

test("a successful task summary cannot erase a failed background check", async t => {
  const { startTaskNow } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Report evidence" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Reported." }],
    async () => { await hold.wait(); throw new Error("The check failed."); });
  const started = await startTaskNow(job.id);
  try { await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply"); }
  finally { hold.open(); }
  assert.equal((await started.finished).status, "unverified");
  assert.equal(seen.parent.length, 3);
  assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: job.id } })).lastStatus, "unverified");
  assert.equal((await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${job.id}` } })).title, "task-unverified");
});

test("a provider ignoring the final answer request cannot keep invoking the same tool", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-repeat-")));
  const grant = await createGrant({ path: root });
  try {
    await writeFile(join(root, "notes.txt"), "same bytes");
    const { id: chatId } = await db.chat.create({ data: { title: "Check notes", workspaceGrantId: grant.id } });
    const seen = script(t, [], call => call < 8
      ? { tool: { name: "readProjectFile", input: { grantId: grant.id, path: "notes.txt" } } }
      : { text: "Should have stopped." });
    await runTaskAgent({ task:"Check notes",chatId,modelRef:CHAT_MODEL_REF,parentToolCallId:"repeat",
      userText:["Check notes"],toolIds:["readProjectFile"] });
    assert.equal(seen.subagent.length,5);
    assert.match(seen.subagent[3].prompt,/Change approach/);
    assert.deepEqual(seen.subagent[4].tools,[]);
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-repeat-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

test("an abbreviated notice offers its reader directly and one search brings the matching original text to the model", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Delivery notes" });
  const id = "sa_delivery_12";
  const padding = "The carrier checked the route. ".repeat(900);
  const report = padding + "Dispatched at 14:36 from Bremen." + padding;
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Carrier", toolCallId: "carrier",
    task: "Check", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search: "dispatched" } } },
    { text: "14:36" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "When was the parcel dispatched?");
  assert.equal(seen.parent.length, 2);
  assert.ok(seen.parent[0].tools.includes("checkSubagents"));
  assert.ok(!seen.parent[0].tools.includes("runSubagent"));
  assert.doesNotMatch(seen.parent[0].prompt, /14:36/);
  assert.match(seen.parent[1].prompt, /Dispatched at 14:36 from Bremen/);
  assert.match(seen.parent[0].prompt, /Omitted text/);
  assert.match(seen.parent[1].prompt, /Previously announced background reports/);
  assert.doesNotMatch(seen.parent[1].prompt, /Omitted text/);
  assert.ok(!seen.parent[1].prompt.includes(padding));
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
  assert.equal((await subagents.readSubagent(chat.id, id))?.report, report);
});

test("partial pages and empty searches leave the missing report detail open for verification", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Release notes" });
  const id = "sa_release_notes";
  const padding = "Unchanged component.\n".repeat(500);
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Release", toolCallId: "release",
    task: "Review", background: true, report: padding + "Renderer updated to v4.7\n" + padding, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id } } },
    { tool: { name: "checkSubagents", input: { id, search: "renderer version" } } },
    { tool: { name: "checkSubagents", input: { id, search: "renderer" } } },
    { text: "v4.7" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Which renderer version shipped?");
  for (const step of seen.parent.slice(0, 3)) {
    assert.doesNotMatch(step.prompt, /v4\.7|Previously announced background reports/);
    assert.match(step.prompt, /Omitted text/);
  }
  assert.match(seen.parent[1].prompt, /Partial record/);
  assert.match(seen.parent[2].prompt, /No literal match/);
  assert.match(seen.parent[3].prompt, /Renderer updated to v4\.7/);
  assert.match(seen.parent[3].prompt, /Previously announced background reports/);
});

test("a report finishing during a search still announces its result when the literal is absent", async t => {
  const chat = await createChat({ title: "Late result" });
  const id = "sa_late_search";
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search: "dispatched" } }, before: async () => {
      await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Carrier", toolCallId: "late",
        task: "Check", background: true, report: "Pickup cancelled by vendor.", status: "done", finishedAt: new Date() } });
    } },
    { text: "The pickup was cancelled." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Was the shipment dispatched?");
  assert.doesNotMatch(seen.parent[0].prompt, /Pickup cancelled/);
  assert.match(seen.parent[1].prompt, /"matches":\[\]/);
  assert.match(seen.parent[1].prompt, /Automatic notice from RiA.*Pickup cancelled by vendor/);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
});

test("multiple completed reports are delivered once as a shared preview while full records remain readable", async t => {
  const chat = await createChat({ title: "Parallel review" });
  const report = "Begin evidence " + "细节".repeat(20_000) + " End evidence";
  const add = (i: number) => db.subagentRun.create({ data: {
    id: "sa_report_" + i, chatId: chat.id, toolCallId: "sub-" + i, title: "Review " + i, task: "Check",
    background: true, report, status: "done", finishedAt: new Date(i + 1),
  } });
  await add(0);
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: {} }, before: async () => { await add(1); } },
    { text: "Reviewed." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Combine the two reports.");
  assert.equal(seen.parent.length, 2);
  const prompt = seen.parent[1].prompt;
  assert.equal(prompt.split("Automatic notice from RiA").length, 2);
  assert.doesNotMatch(prompt, /Previously announced background reports/, "a later arrival makes the batch new again");
  assert.match(prompt, /Begin evidence.*End evidence/);
  assert.match(prompt, /sa_report_0.*sa_report_1/);
  assert.ok(!prompt.includes(report));
  const saved = await subagents.listSubagents(chat.id);
  assert.deepEqual(saved.map(item => item.report), [report, report]);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 1);
});
