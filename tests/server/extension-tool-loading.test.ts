import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { ModelMessage, UIMessage } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";
import { startExtensionService } from "../helpers/extension-service";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const loadingRoute = await import("@/app/api/extensions/[id]/loading/route");
const { createChat } = await import("@/lib/chat/store");
const { createChatToolSet } = await import("@/tools/execution");
const { activeToolIds, deferralThreshold, toolLoadingOf, DEFERRAL_COUNT, DEFERRAL_THRESHOLD_TOKENS, FIND_TOOLS_ID } = await import("@/tools/deferred");
const { EXTENSION_LIMITS, externalToolId, externalToolIdPattern } = await import("@/lib/extensions/schema");
const { saveExtension, testExtension, activateExtension, setExtensionToolLoading } = await import("@/lib/extensions/store");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder"; process.env.RIA_EXTENSION_KEY = randomBytes(32).toString("base64");
  await db.chat.deleteMany({}); await db.extension.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

/** A tested, enabled connection whose tools are as given; nothing is called, so no service is needed. */
async function connection(name: string, tools: Array<{ name: string; description: string; alwaysLoad?: boolean }>) {
  const id = randomUUID();
  await db.extension.create({ data: { id, name, kind: "mcp-http", config: { type: "mcp-http", url: "http://127.0.0.1:9/mcp" }, enabled: true, revision: 1, testedRevision: 1,
    tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: { type: "object", properties: { text: { type: "string" } } }, enabled: true, alwaysLoad: tool.alwaysLoad ?? false })) } });
  return { id, toolId: (tool: string) => externalToolId(id, tool) };
}
// Each about 1.5 KB, so twenty pass the threshold together.
const long = (subject: string) => `${subject}. ${"Detailed usage notes for this operation. ".repeat(36)}`;
const many = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `tool_${index}`, description: long(index === 7 ? "Create calendar events for a team" : `Operation number ${index}`) }));

test("a few extension tools are all sent in full, with no search tool", async () => {
  const small = await connection("Small", [{ name: "echo", description: "Echo a value." }, { name: "ping", description: "Ping the service." }]);
  const tools = await createChatToolSet();
  assert.ok(tools[small.toolId("echo")] && tools[small.toolId("ping")]);
  assert.equal(tools[FIND_TOOLS_ID], undefined);
  assert.equal(toolLoadingOf(tools), null);
  assert.equal(activeToolIds(tools, []), null);
});

test("only a distinct configured backup with tool support constrains discovery", async () => {
  const { fallbackToolBudget } = await import("@/tools/execution");
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const { modelRefKey } = await import("@/lib/models/preferences-schema");
  const { contextBudget } = await import("@/lib/models/context-budget");
  const preferences = await getModelPreferences();
  const primary = contextBudget({ contextLength: 128_000 });
  const ref = { providerId: "openrouter", modelId: "fixture/smaller" } as const;
  const source = preferences.library.find(item => modelRefKey(item) === modelRefKey(CHAT_MODEL_REF))!;
  const backup = { ...source, ...ref, supportsTools: true, contextLength: 64_000 };
  preferences.library.push(backup);
  preferences.contextLimits[modelRefKey(ref)] = { contextLength: 32_000, maxOutputTokens: null };
  const budget = () => fallbackToolBudget(CHAT_MODEL_REF, preferences);
  assert.equal(budget(), undefined);
  preferences.chat.fallback = ref;
  assert.equal(fallbackToolBudget(ref, preferences), undefined);
  assert.equal(budget()?.contextWindow, 32_000);
  const big = await connection("Shared", many(7));
  const active = async () => activeToolIds(await createChatToolSet({ budget: primary, fallbackBudget: budget() }), []);
  assert.ok(!(await active())!.includes(big.toolId("tool_0")));
  backup.supportsTools = false;
  assert.equal(budget(), undefined);
  assert.equal(await active(), null);
  backup.supportsTools = true;
  const key = process.env.OPENROUTER_API_KEY!;
  delete process.env.OPENROUTER_API_KEY;
  try { assert.equal(budget(), undefined); }
  finally { process.env.OPENROUTER_API_KEY = key; }
});

test("past the size, extension tools are listed by name and a line each, and the ones set to always load are sent in full", async () => {
  const big = await connection("Workspace", [...many(20), { name: "status", description: long("Report the workspace status"), alwaysLoad: true }]);
  const tools = await createChatToolSet();
  const loading = toolLoadingOf(tools)!;
  assert.ok(loading, `twenty tools of about 1.5 KB pass ${DEFERRAL_THRESHOLD_TOKENS} tokens`);
  assert.equal(loading.deferred.size, 20);
  const description = String(tools[FIND_TOOLS_ID].description);
  assert.match(description, new RegExp(`${big.toolId("tool_7")}: Workspace · tool_7 — Create calendar events for a team\\.`));
  assert.ok(!description.includes("Detailed usage notes"), "only the first sentence is listed");
  const active = activeToolIds(tools, [])!;
  assert.ok(active.includes(FIND_TOOLS_ID) && active.includes("createTask"), "built-in tools stay");
  assert.ok(active.includes(big.toolId("status")), "an always-load tool is sent");
  assert.ok(!active.includes(big.toolId("tool_0")));
  // Every tool stays defined, so a loaded or approved call still runs with its approval and binding.
  assert.ok(tools[big.toolId("tool_0")]?.needsApproval);
});

test("only visible definitions affect built-in discovery and a loaded tool cannot bypass a later restriction", async t => {
  const { contextBudget } = await import("@/lib/models/context-budget");
  const big = await connection("Calendar", [...many(36), { name: "timezone", description: "Local zone.", alwaysLoad: true }]);
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const path = await mkdtemp(join(tmpdir(), "ria-mixed-"));
  const grant = await createGrant({ path });
  t.after(async () => { await revokeGrant(grant.id); await rm(path, { recursive: true, force: true }); });
  const chat = await db.chat.create({ data: { title: "Mixed discovery", workspaceGrantId: grant.id } });
  const large = await createChatToolSet({ chatId: chat.id, budget: contextBudget({ contextLength: 128_000 }) });
  assert.ok(activeToolIds(large, [])!.includes("editProjectFiles"), JSON.stringify(activeToolIds(large, [])));
  const options = { chatId: chat.id, budget: contextBudget({ contextLength: 32_000 }) };
  const small = await createChatToolSet(options);
  const initial = activeToolIds(small, [])!;
  const find = (query: string) => small[FIND_TOOLS_ID].execute!({ query }, { toolCallId: "query", messages: [] }) as Promise<{ loaded: string[] }>;
  assert.ok((await find("diagnostics")).loaded.includes("navigateProjectCode"), "search includes details beyond the catalog summary");
  assert.deepEqual((await find(grant.id)).loaded, [], "workspace metadata is not indexed");
  assert.ok(initial.includes(big.toolId("timezone")));
  for (const id of ["readProjectFile", "editProjectFile", "searchProjectFiles", "runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand"]) {
    assert.ok(initial.includes(id), id);
  }
  const sources = ["readExternalProjectFile", "searchKnowledge", "readWebPage", "webSearch", "extractMemory"];
  const lookup = await small[FIND_TOOLS_ID].execute!({ names: sources }, { toolCallId: "sources", messages: [] }) as { loaded: string[] };
  assert.deepEqual(new Set(lookup.loaded), new Set(sources), "specialized sources remain discoverable in a small window");
  assert.ok(!initial.includes("editProjectFiles") && !initial.includes(big.toolId("tool_7")));
  const names = ["editProjectFiles", big.toolId("tool_7")];
  const value = await small[FIND_TOOLS_ID].execute!({ names }, { toolCallId: "load", messages: [] }) as { loaded: string[] };
  assert.deepEqual(new Set(value.loaded), new Set(names));
  const history: ModelMessage[] = [{ role: "tool", content: [{ type: "tool-result", toolCallId: "load", toolName: FIND_TOOLS_ID, output: { type: "json", value } }] }];
  const next = await createChatToolSet(options);
  const available = activeToolIds(next, history)!;
  assert.ok(names.every(name => available.includes(name)));
  assert.ok(!available.includes("organizeProjectFile"));
  assert.deepEqual(activeToolIds(next, []), initial, "after a fold, old results no longer load tools");
  const restricted = await createChatToolSet({ ...options, toolIds: ["readProjectFile"] });
  assert.ok(names.every(name => !((activeToolIds(restricted, history) ?? Object.keys(restricted)).includes(name))));
  assert.ok(!restricted[FIND_TOOLS_ID]?.description?.includes("editProjectFiles"));
  const { createStepContext } = await import("@/lib/chat/step-context");
  const { buildSystemPrompt } = await import("@/lib/chat/model-context");
  const { stepToolOffer } = await import("@/tools/deferred");
  const { prepareToolDefinitions } = await import("@/lib/chat/tool-definitions");
  const definitions = await prepareToolDefinitions(next);
  const system = buildSystemPrompt(true, [], undefined, { memory: true });
  const context = createStepContext({ budget: options.budget, system, summarize: async () => "covered",
    handoff: { state: "covered", calls: ["load"] } });
  const selected: string[][] = [];
  const selectTools = (covered: ReadonlySet<string>) => {
    const offer = stepToolOffer(next, definitions, history, covered);
    selected.push(offer.activeTools!);
    return offer;
  };
  history.unshift({ role: "assistant", content: [{ type: "tool-call", toolName: FIND_TOOLS_ID, toolCallId: "load", input: { names } }] });
  history.push({ role: "user", content: "Check the project and calendar before rescheduling the review." });
  const prepared = await context.prepare(history, { selectTools });
  assert.ok(!prepared.messages.some(message => message.role === "tool"));
  assert.deepEqual(selected.at(-1), initial);
  const previous = context.report.breakdown!.extensionTools;
  history.push({ role: "assistant", content: [{ type: "tool-call", toolName: FIND_TOOLS_ID, toolCallId: "again", input: { names } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "again", toolName: FIND_TOOLS_ID, output: { type: "json", value } }] });
  await context.prepare(history, { selectTools });
  assert.deepEqual(selected.at(-1), available);
  assert.ok(context.report.breakdown!.extensionTools > previous);
  history.push({ role: "assistant", content: "Ready" });
  await context.prepare(history, { selectTools, force: true });
  assert.equal(context.report.compactions, 1);
  assert.deepEqual(selected.at(-1), initial, "the same step drops definitions when the discovery is folded");
  await context.prepare(history, { selectTools: covered => stepToolOffer(next, definitions, history, covered, []) });
  assert.equal(context.report.breakdown?.tools, 0);
  assert.equal(context.report.breakdown?.extensionTools, 0);
});

test("searching loads the matching tools, by words or by exact name, and only those are offered from the next step", async () => {
  const big = await connection("Workspace", many(20));
  const tools = await createChatToolSet();
  const find = (input: unknown) => tools[FIND_TOOLS_ID].execute!(input, { toolCallId: "find", messages: [] });
  const byWords = await find({ query: "calendar events" }) as { loaded: string[]; tools: Array<{ name: string; description: string }> };
  assert.deepEqual(byWords.loaded, [big.toolId("tool_7")]);
  assert.equal(byWords.tools[0].description, "Create calendar events for a team.");
  const details = await find({ query: "Detailed" }) as { loaded: string[] };
  assert.ok(details.loaded.length > 0, "search still indexes text beyond the summary");
  const byName = await find({ names: [big.toolId("tool_3"), "nothing-like-this"] }) as { loaded: string[]; notFound?: string[] };
  assert.deepEqual(byName.loaded, [big.toolId("tool_3")]);
  assert.deepEqual(byName.notFound, ["nothing-like-this"]);
  const history: ModelMessage[] = [{ role: "tool", content: [{ type: "tool-result", toolCallId: "find", toolName: FIND_TOOLS_ID, output: { type: "json", value: byWords } }] }];
  const active = activeToolIds(tools, history)!;
  assert.ok(active.includes(big.toolId("tool_7")));
  assert.ok(!active.includes(big.toolId("tool_3")), "a search result not in the conversation loads nothing");
});

test("in a conversation, the model sees the list first and the loaded tool in full from its next step", async t => {
  const big = await connection("Workspace", many(20));
  const calls: Array<{ tools: string[]; loadedDescription?: string }> = [];
  const steps = [{ tool: { name: FIND_TOOLS_ID, input: { names: [big.toolId("tool_7")] } } }, { text: "Ready to create the event." }];
  t.mock.method(languageModel, "doStream", async (options: { tools?: Array<{ name: string; description?: string }> }) => {
    const step = steps[calls.length] ?? { text: "Done." };
    calls.push({ tools: (options.tools ?? []).map(tool => tool.name),
      loadedDescription: options.tools?.find(tool => tool.name === big.toolId("tool_7"))?.description });
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if ("tool" in step && step.tool) controller.enqueue({ type: "tool-call", toolCallId: `call-${calls.length}`, toolName: step.tool.name, input: JSON.stringify(step.tool.input) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: (step as { text: string }).text }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: "tool" in step ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const chat = await createChat({ title: "Deferred tools" });
  const message: UIMessage = { id: "user-1", role: "user", parts: [{ type: "text", text: "Put the review on the team calendar." }] };
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId: chat.id, messages: [message] }) }));
  assert.equal(response.status, 200);
  await wireText(response);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].tools.includes(FIND_TOOLS_ID));
  assert.ok(!calls[0].tools.some(name => externalToolIdPattern.test(name)), "no extension tool is sent in full at first");
  assert.ok(calls[1].tools.includes(big.toolId("tool_7")), "the loaded tool is sent from the next step");
  assert.ok(calls[1].loadedDescription?.includes(long("Create calendar events for a team")));
  assert.equal(calls[1].tools.filter(name => externalToolIdPattern.test(name)).length, 1);
});

test("always load is saved without a new revision, survives a fresh detection, and is refused for an unknown tool", async t => {
  const service = await startExtensionService(); t.after(() => service.close());
  const row = await saveExtension({ name: "Fixture", config: { type: "mcp-http", url: `${service.origin}/mcp` } });
  const tested = await testExtension(row.id, row.revision);
  const enabled = await activateExtension(row.id, { revision: tested.revision, enabled: true, tools: tested.tools.map(tool => tool.name) });
  const name = enabled.tools[0].name;
  const saved = await setExtensionToolLoading(row.id, { revision: enabled.revision, alwaysLoad: [name] });
  assert.equal(saved.revision, enabled.revision, "approvals bound to the revision stay valid");
  assert.equal(saved.tools[0].alwaysLoad, true);
  assert.equal((await testExtension(row.id, saved.revision)).tools[0].alwaysLoad, true);
  await assert.rejects(setExtensionToolLoading(row.id, { revision: saved.revision, alwaysLoad: ["missing"] }));
  await assert.rejects(setExtensionToolLoading(row.id, { revision: saved.revision + 5, alwaysLoad: [] }), /刷新|refresh/i);
  const response = await loadingRoute.PUT(new NextRequest(`http://localhost/api/extensions/${row.id}/loading`, { method: "PUT", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ revision: saved.revision, alwaysLoad: [] }) }), { params: Promise.resolve({ id: row.id }) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).data.tools[0].alwaysLoad, false);
});

test("a long catalog provides callable names even for oversized connection and tool labels", async () => {
  const { findExtensionToolsInput } = await import("@/tools/definitions/find-extension-tools");
  const prefix = "z".repeat(198);
  const big = await connection("Calendar", Array.from({ length: 40 }, (_, i) => ({ name: prefix + i, description: "Book a meeting." })));
  const tools = await createChatToolSet();
  const id = big.toolId(prefix + 39);
  const entry = tools[FIND_TOOLS_ID].description!.split("\n").find(line => line.startsWith("- " + id + ":"));
  assert.ok(entry);
  const input = findExtensionToolsInput.parse({ names: [entry.slice(2).split(":")[0]] });
  const output = await tools[FIND_TOOLS_ID].execute!(input, { toolCallId: "long", messages: [] }) as { loaded: string[] };
  assert.deepEqual(output.loaded, [id]);
});

test("many small tools are deferred by their number, not only their size", async () => {
  const tiny = await connection("Tiny", Array.from({ length: 40 }, (_, index) => ({ name: `op_${index}`, description: `Operation ${index}.` })));
  const tools = await createChatToolSet();
  const loading = toolLoadingOf(tools)!;
  assert.ok(loading, `${DEFERRAL_COUNT + 8} tools pass ${DEFERRAL_COUNT}, though they are small`);
  assert.equal(loading.deferred.size, 40);
  assert.ok(!activeToolIds(tools, [])!.includes(tiny.toolId("op_0")));
});

test("a long list names each tool only, and a name from it or words for what it does still load it", async () => {
  const wide = await connection("Wide", Array.from({ length: 200 }, (_, index) => ({ name: `op_${index}`, description: index === 150 ? "Book a meeting room for a team." : `Operation number ${index}.` })));
  const tools = await createChatToolSet();
  const description = String(tools[FIND_TOOLS_ID].description);
  assert.match(description, /^- Wide · op_150$/m);
  assert.ok(!description.includes(wide.toolId("op_150")) && !description.includes("Operation number"), "no ids or summaries in a long list");
  assert.ok(Buffer.byteLength(description) < 8 * 1024, "two hundred names cost every request little");
  const find = (input: unknown) => tools[FIND_TOOLS_ID].execute!(input, { toolCallId: "find", messages: [] }) as Promise<{ loaded: string[] }>;
  assert.deepEqual((await find({ names: ["Wide · op_150"] })).loaded, [wide.toolId("op_150")]);
  assert.deepEqual((await find({ query: "meeting room" })).loaded, [wide.toolId("op_150")]);
});

test("far more tools than before can be enabled, while always-loaded ones stay within what every request carries", async () => {
  const names = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}_${index}`);
  const add = async (name: string, count: number) => {
    const id = randomUUID();
    await db.extension.create({ data: { id, name, kind: "mcp-http", config: { type: "mcp-http", url: "http://127.0.0.1:9/mcp" }, enabled: false, revision: 1, testedRevision: 1,
      tools: names(count, name).map(tool => ({ name: tool, description: `${tool}.`, inputSchema: { type: "object" }, enabled: false, alwaysLoad: false })) } });
    return id;
  };
  const first = await add("first", 150), second = await add("second", 106);
  const enabled = await activateExtension(first, { revision: 1, enabled: true, tools: names(150, "first"), alwaysLoad: names(EXTENSION_LIMITS.alwaysLoadTools, "first") });
  assert.equal(enabled.tools.filter(tool => tool.enabled).length, 150);
  await assert.rejects(activateExtension(second, { revision: 1, enabled: true, tools: names(106, "second"), alwaysLoad: ["second_0"] }), /始终加载|Always load/, "one more always-loaded tool than every request carries");
  const both = await activateExtension(second, { revision: 1, enabled: true, tools: names(106, "second") });
  assert.equal(both.tools.filter(tool => tool.enabled).length, 106, `${EXTENSION_LIMITS.enabledTools} enabled in all`);
  await assert.rejects(setExtensionToolLoading(second, { revision: both.revision, alwaysLoad: ["second_0"] }), /始终加载|Always load/);
  const third = await add("third", 1);
  await assert.rejects(activateExtension(third, { revision: 1, enabled: true, tools: ["third_0"] }), new RegExp(String(EXTENSION_LIMITS.enabledTools)), "past the total");
});

test("the size that defers follows the model's context window, up to the bound that keeps each request's cost down", async () => {
  assert.equal(deferralThreshold(null), DEFERRAL_THRESHOLD_TOKENS, "a window not known gets the bound");
  assert.equal(deferralThreshold(1_000_000), DEFERRAL_THRESHOLD_TOKENS, "a large window does not send more with every request");
  assert.equal(deferralThreshold(32_768), 3_276, "a small one defers at a tenth of it");
  // Eight tools of a few hundred tokens: sent in full to a model of an ordinary window, deferred for a small one.
  const few = await connection("Few", Array.from({ length: 8 }, (_, index) => ({ name: `op_${index}`, description: `${"Operation details. ".repeat(60)}${index}` })));
  assert.equal(toolLoadingOf(await createChatToolSet({ modelRef: CHAT_MODEL_REF })), null);
  const settings = await seedTestModelPreferences(db);
  settings.contextLimits = { [`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`]: { contextLength: 16_384, maxOutputTokens: null } };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const small = toolLoadingOf(await createChatToolSet({ modelRef: CHAT_MODEL_REF }));
  assert.ok(small?.deferred.has(few.toolId("op_0")), "past a tenth of a 16K window");
});

test("discovery and repeated offers reuse the bound schema while each request validates its own tools", async () => {
  const { contextBudget } = await import("@/lib/models/context-budget");
  const { prepareToolDefinitions } = await import("@/lib/chat/tool-definitions");
  const { asSchema } = await import("ai");
  const budget = contextBudget({ contextLength: 32_000 });
  const registry = await createChatToolSet({ budget });
  const first = await prepareToolDefinitions(registry);
  const next = await prepareToolDefinitions(registry);
  assert.deepEqual(first, next);
  for (const [i, def] of first.entries()) {
    const current = next[i];
    if (def.type === "function" && current.type === "function") assert.equal(def.inputSchema, current.inputSchema);
  }
  const schema = asSchema(registry.checkSubagents.inputSchema);
  assert.equal((await schema.validate!({ offset: 10 }))?.success, false);
  assert.equal((await schema.validate!({ id: "review", offset: -1 }))?.success, false);
  assert.equal((await schema.validate!({ id: "review", offset: 10 }))?.success, true);
  for (const input of [{ search: "subject" }, { id: "review", search: " " },
    { id: "review", search: "x".repeat(121) }, { id: "review", search: "subject", offset: 0 },
    { id: "review", searchOffset: 1 }, { search: "test", searchOffset: 1 },
    { id: "review", search: "test", searchOffset: -1 }, { id: "review", search: "test", searchOffset: 1.5 },
    { id: "review", search: "test", searchOffset: 12, offset: 0 }]) {
    assert.equal((await schema.validate!(input))?.success, false);
  }
  assert.equal((await schema.validate!({ id: "review", search: "subject" }))?.success, true);
  assert.equal((await schema.validate!({ id: "review", search: "subject", searchOffset: 123 }))?.success, true);
  const restricted = await createChatToolSet({ budget, toolIds: ["readProjectFile"] });
  assert.equal(restricted.checkSubagents, undefined);
  assert.equal(restricted.analyzeReport, undefined);
  assert.ok(registry.analyzeReport);
  const { stepToolOffer } = await import("@/tools/deferred");
  for (const override of [[], ["readProjectFile"]]) {
    const offer = stepToolOffer(registry, first, [], new Set(), override, "checkSubagents");
    assert.deepEqual(offer.activeTools, override);
    assert.ok(!offer.tools?.some(tool => tool.name === "checkSubagents"));
    assert.ok(!stepToolOffer(registry, first, [], new Set(), override, ["checkSubagents", "analyzeReport"])
      .tools?.some(tool => tool.name === "analyzeReport"));
  }
  const allowed = stepToolOffer(restricted, await prepareToolDefinitions(restricted), [], new Set(), undefined, "checkSubagents");
  assert.ok(!allowed.tools?.some(tool => tool.name === "checkSubagents"));
  const another = await createChatToolSet({ budget });
  assert.notEqual(another.checkSubagents.inputSchema, schema);
});
