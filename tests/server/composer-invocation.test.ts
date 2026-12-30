import assert from "node:assert/strict";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { createTempDirectory } from "../helpers/temp-directory";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const runRoute = await import("@/app/api/tools/run/route");
const catalogRoute = await import("@/app/api/tools/route");
const { createChat } = await import("@/lib/chat/store");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { resolveInvocation } = await import("@/lib/chat/invocation");
const { saveAssistant } = await import("@/lib/assistants/store");
const { assistantConfigSchema } = await import("@/lib/assistants/schema");
const { decodePersistedAssistantToolMessage, decodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const { listToolDescriptors, listPublicToolCatalog } = await import("@/tools/catalog");
const { templateAllowsTool } = await import("@/tools/template-access");
const { slashQuery, filterSlashItems } = await import("@/features/chat/slash-menu");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  await compactionsSettled();
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({}); await db.scheduledJob.deleteMany({}); await db.pluginPackage.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const post = (body: unknown) => chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));
const user = (id: string, text: string, invocation?: unknown): UIMessage => ({ id, role: "user", ...(invocation ? { metadata: { invocation } } : {}), parts: [{ type: "text", text }] });
type Step = { tool?: { name: string; input: unknown }; text?: string };
function script(t: TestContext, steps: Step[]) {
  const calls: { tools: string[]; prompt: string }[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    const step = steps[calls.length] ?? { text: "Done." };
    calls.push({ tools: (options.tools ?? []).map(tool => tool.name), prompt: JSON.stringify(options.prompt) });
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step.tool) controller.enqueue({ type: "tool-call", toolCallId: `call-${calls.length}`, toolName: step.tool.name, input: JSON.stringify(step.tool.input) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: step.text ?? "Done." }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: step.tool ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  return calls;
}
const searchChoice = { tool: { id: "searchKnowledge", label: "知识检索" } };

test("the chosen tool is the only one offered at first, then every tool returns, and the choice is saved with the message", async t => {
  const calls = script(t, [{ tool: { name: "searchKnowledge", input: { query: "周报" } } }, { text: "Found it." }]);
  const chat = await createChat({ title: "Chosen tool" });
  const response = await post({ chatId: chat.id, messages: [user("chosen-user", "查一下周报", searchChoice)] });
  assert.equal(response.status, 200);
  await wireText(response);
  assert.deepEqual(calls[0].tools, ["searchKnowledge"]);
  assert.ok(calls[1].tools.length > 1 && calls[1].tools.includes("createTask"));
  assert.match(calls[0].prompt, /The user chose the tool searchKnowledge/);
  const saved = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "user" } });
  assert.deepEqual(decodePersistedUserMessage(saved.content)?.invocation, searchChoice);
  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  assert.equal(decodePersistedAssistantToolMessage(answer.content)?.skippedTool, undefined);
});

test("an answer that skipped the chosen tool says so instead of implying it ran", async t => {
  const calls = script(t, [{ text: "From memory." }]);
  const chat = await createChat({ title: "Skipped tool" });
  await wireText(await post({ chatId: chat.id, messages: [user("skip-user", "查一下周报", searchChoice)] }));
  assert.equal(calls.length, 1);
  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  assert.equal(decodePersistedAssistantToolMessage(answer.content)?.skippedTool, "searchKnowledge");
});

test("a skipped tool follows the reply's id and current language even when the original selection is missing or stale", async () => {
  const { skippedToolName } = await import("@/features/chat/use-tools");
  const previous = { invocation: searchChoice };
  assert.equal(skippedToolName([], "searchKnowledge", previous, "en-US"), "Knowledge search");
  assert.equal(skippedToolName([], "saveMemory", previous, "en-US"), "Save knowledge entry");
  assert.equal(skippedToolName([], "searchKnowledge", undefined, "zh-CN"), "知识检索");
  const extension = { invocation: { tool: { id: "extA", label: "知识检索" } } };
  assert.equal(skippedToolName([], "extA", extension, "en-US"), "知识检索", "a removed extension keeps its own name");
  assert.equal(skippedToolName([], "extB", extension, "en-US"), "extB");
  assert.equal(skippedToolName([], undefined, previous, "en-US"), null);
});

test("a message with no choice offers every tool from the start", async t => {
  const calls = script(t, [{ text: "Hello." }]);
  const chat = await createChat({ title: "No choice" });
  await wireText(await post({ chatId: chat.id, messages: [user("plain-user", "你好")] }));
  assert.ok(calls[0].tools.length > 1);
  assert.doesNotMatch(calls[0].prompt, /Chosen by the user/);
});

test("a choice that cannot be honoured refuses the message before any model call", async t => {
  const calls = script(t, []);
  const chat = await createChat({ title: "Refused" });
  for (const [invocation, status] of [
    [{ tool: { id: "runTerminalCommand", label: "终端" } }, 400],
    [{ tool: { id: "noSuchTool", label: "没有" } }, 400],
    [{ skills: [{ packageId: "missing", skillId: "gone", label: "已卸载" }] }, 404],
  ] as const) {
    const response = await post({ chatId: chat.id, messages: [user(`refused-${status}-${JSON.stringify(invocation).length}`, "试试", invocation)] });
    assert.equal(response.status, status, JSON.stringify(invocation));
  }
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 0, "a refused message goes back to the composer and is not also saved");
  const template = await saveAssistant(assistantConfigSchema.parse({ name: "No search", instructions: "Help", tools: ["createTask"] }));
  const limited = await createChat({ title: "Template", assistantTemplateId: template.id });
  assert.equal((await post({ chatId: limited.id, messages: [user("refused-template", "查一下", searchChoice)] })).status, 400);
  assert.equal(calls.length, 0);
  const ephemeral = await db.chat.create({ data: { title: "No memory", ephemeral: true } });
  assert.equal((await post({ chatId: ephemeral.id, messages: [user("refused-memory", "记住这个", { tool: { id: "extractMemory", label: "整理长期记忆" } })] })).status, 400, "that one is the model's own");
  // Search needs a provider key that this environment has taken away.
  process.env.OPENROUTER_API_KEY = "";
  await assert.rejects(resolveInvocation({ tool: { id: "webSearch", label: "联网搜索" } }, { modelSupportsTools: true, modelRef: CHAT_MODEL_REF }), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(resolveInvocation(searchChoice, { modelSupportsTools: false }), { code: "VALIDATION_ERROR" });
});

test("chosen skills start as references and load independently without narrowing the tools", async t => {
  const calls = script(t, ["tone", "outline"].map(skillId => ({
    tool: { name: "readPluginSkill", input: { packageId: "writing-pack", skillId } },
  })));
  const skill = (id: string, name: string) => ({ id, name, description: "A skill", instructions: `Instructions of ${name}.` });
  await db.pluginPackage.create({ data: { id: "writing-pack-row", packageId: "writing-pack", digest: "a".repeat(64), enabled: true, manifest: { format: "ria-plugin", schemaVersion: 1, id: "writing-pack", name: "Writing", version: "1.0.0", description: "Pack", author: "Test", skills: [skill("tone", "Tone"), skill("outline", "Outline")], connections: [] } } });
  const catalog = await catalogRoute.GET(new NextRequest("http://localhost/api/tools?mode=chat", { headers: { cookie: localAccessCookie() } }));
  assert.deepEqual((await catalog.json()).skills.map((item: { skillId: string }) => item.skillId), ["tone", "outline"]);
  const chat = await createChat({ title: "Skills" });
  const response = await post({ chatId: chat.id, messages: [user("skills-user", "写一段", { skills: [{ packageId: "writing-pack", skillId: "tone", label: "Tone" }, { packageId: "writing-pack", skillId: "outline", label: "Outline" }] })] });
  assert.equal(response.status, 200, await response.clone().text());
  await wireText(response);
  assert.equal(calls.length, 3);
  const [catalogMessage, ...request] = JSON.parse(calls[0].prompt);
  assert.match(JSON.stringify(catalogMessage), /writing-pack/);
  assert.match(JSON.stringify(request), /readPluginSkill.*tone.*outline/s);
  assert.doesNotMatch(calls[0].prompt, /Instructions of/);
  assert.match(calls[1].prompt, /Instructions of Tone\./);
  assert.doesNotMatch(calls[1].prompt, /Instructions of Outline\./);
  assert.match(calls[2].prompt, /Instructions of Outline\./);
  assert.ok(calls[0].tools.length > 1);
  const again = await post({ chatId: chat.id, storedHistory: true, messages: [user("skill-history", "New topic.")] });
  await wireText(again);
  assert.match(calls[3].prompt, /guidanceOmitted/);
  assert.doesNotMatch(calls[3].prompt, /Instructions of|The user selected these skills/);

  const preferences = await seedTestModelPreferences(db);
  preferences.library = preferences.library.map(model => ({ ...model, supportsTools: false }));
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const plain = await post({ chatId: chat.id, storedHistory: true, messages: [user("without-reader", "Continue.")] });
  await wireText(plain);
  assert.deepEqual(calls[4].tools, []);
  assert.doesNotMatch(calls[4].prompt, /Instructions of|The user selected these skills/);
});

test("without tools only explicit choices travel, once each and only for the selected message", async t => {
  const calls = script(t, []);
  const preferences = await seedTestModelPreferences(db);
  preferences.library = preferences.library.map(model => ({ ...model, supportsTools: false }));
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  for (const id of ["atlas", "quartz"]) {
    const skills = ["check", "format"].map(skillId => ({
      id: skillId, name: "Same display name", description: "Check or format a record", instructions: `Apply ${id}.${skillId} here.`,
    }));
    await db.pluginPackage.create({ data: { id, packageId: id, digest: "a".repeat(64), enabled: true,
      manifest: { format: "ria-plugin", schemaVersion: 1, id, name: id, version: "1.0.0", description: "Pack", author: "Test", skills, connections: [] } } });
  }
  const chosen = { packageId: "quartz", skillId: "check", label: "Stale label" };
  const chat = await createChat({ title: "Inline skills" });
  const response = await post({ chatId: chat.id, messages: [user("inline-user", "Also format with atlas.", {
    skills: [chosen, { packageId: "atlas", skillId: "check", label: "Check" }, chosen],
  })] });
  assert.equal(response.status, 200);
  await wireText(response);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  const [system, ...rest] = JSON.parse(calls[0].prompt);
  assert.doesNotMatch(JSON.stringify(system), /Plugin skills|Apply (atlas|quartz)/);
  const request = JSON.stringify(rest);
  for (const id of ["atlas", "quartz"]) {
    assert.ok(!request.includes(`Apply ${id}.format here.`));
    assert.equal(request.split(`Apply ${id}.check here.`).length, 2);
  }
  assert.ok(request.indexOf("Apply quartz.check") < request.indexOf("Apply atlas.check"));
  assert.doesNotMatch(request, /Stale label/);
  assert.match(request, /No tools.*blocked/);
  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const breakdown = decodePersistedAssistantToolMessage(answer.content)?.contextBudget?.breakdown;
  assert.ok(breakdown && breakdown.skills > 0);
  const again = await post({ chatId: chat.id, storedHistory: true, messages: [user("follow-up", "Also format with atlas.")] });
  await wireText(again);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].prompt, /Apply (atlas|quartz)|Same display name/);
});

test("an empty tool template receives the selected marketplace entrypoint locally, without its loader or references", async t => {
  const { marketSkillFiles } = await import("../helpers/skill-marketplace-fixture");
  const { skillPackageId, snapshotHash } = await import("@/lib/plugins/skill-source");
  const { installPlugin, setPluginState } = await import("@/lib/plugins/store");
  const { parsePlugin } = await import("@/lib/plugins/schema");
  const repository = "examples/editor", skill = "community-writing";
  const files = marketSkillFiles.map(file => file.path === "SKILL.md" ? { ...file, contents: file.contents + "FINAL_SKILL_LINE" } : file);
  const plugin = await installPlugin(parsePlugin({
    format: "ria-plugin", schemaVersion: 1, id: skillPackageId(repository, skill), name: skill, description: "Edit", version: "1.0.0", author: "Test",
    skills: [{ id: "main", name: "Editorial", description: "Edit", instructions: "LOADER_STUB" }],
    marketplace: { provider: "skills.sh", repository, skill, files, hash: "a".repeat(64), contentHash: snapshotHash(files) },
  }));
  await setPluginState(plugin.id, { revision: plugin.revision, enabled: true });
  const template = await saveAssistant(assistantConfigSchema.parse({ name: "Text only", instructions: "Help", tools: [] }));
  const chat = await createChat({ title: "Edit", assistantTemplateId: template.id });
  const calls = script(t, []);
  const skills = [{ packageId: plugin.packageId, skillId: "main", label: "Editorial" }];
  const response = await post({ chatId: chat.id, messages: [user("market", "Edit this.", { skills })] });
  assert.equal(response.status, 200);
  await wireText(response);
  assert.deepEqual(calls[0].tools, []);
  assert.match(calls[0].prompt, /SKILL_MARKET_MAIN.*FINAL_SKILL_LINE/);
  assert.doesNotMatch(calls[0].prompt, /LOADER_STUB|SKILL_MARKET_REFERENCE|SKILL_SCRIPT_MUST_NOT_EXECUTE/);
  const plain = await post({ chatId: chat.id, chatOnly: true, storedHistory: true, messages: [user("plain", "Follow up.")] });
  await wireText(plain);
  assert.doesNotMatch(calls[1].prompt, /SKILL_MARKET_MAIN|community-writing|LOADER_STUB/);

  // The mock reports ten tokens regardless of input. Start the small model without that calibration.
  await db.modelContextCalibration.deleteMany({});
  const limited = await seedTestModelPreferences(db);
  limited.library = limited.library.map(model => ({ ...model, contextLength: 4096 }));
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: limited } });
  const small = await createChat({ title: "Limited", assistantTemplateId: template.id });
  const oversized = await post({ chatId: small.id, messages: [user("too-large", "Edit this.", { skills })] });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, "CONTEXT_LIMIT");
  assert.equal(calls.length, 2);
  assert.equal(await db.message.count({ where: { chatId: small.id } }), 0);

  // A rejected tool-enabled turn must also leave the draft out of stored history.
  const full = await createChat({ title: "All tools" });
  const refused = await post({ chatId: full.id, messages: [user("long-request", "Text ".repeat(4_000), { skills })] });
  assert.equal(refused.status, 413);
  assert.equal((await refused.json()).error.code, "CONTEXT_LIMIT");
  assert.equal(calls.length, 2);
  assert.equal(await db.message.count({ where: { chatId: full.id } }), 0);
});

test("the direct route converts a library document, and refuses what a conversation should do", async () => {
  const { indexDocument } = await import("@/lib/documents/store");
  const { document } = await indexDocument({ filename: "周报.md", format: "md", byteSize: 20, pages: [{ pageNumber: null, text: "# 周报\n\n内容" }] });
  const run = (body: unknown) => runRoute.POST(new NextRequest("http://localhost/api/tools/run", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));
  const converted = await run({ tool: "convertDocument", input: { documentId: document.id, format: "docx" } });
  assert.equal(converted.status, 200);
  const output = (await converted.json()).data;
  assert.equal(output.filename, "周报.docx");
  assert.match(output.downloadUrl, new RegExp(`^/api/documents/${document.id}/export\\?format=docx&version=`));
  assert.equal((await run({ tool: "convertDocument", input: { format: "docx" } })).status, 400, "a source is required");
  assert.equal((await run({ tool: "convertDocument", input: { documentId: document.id, attachmentId: document.id, format: "docx" } })).status, 400, "only one source");
  assert.equal((await run({ tool: "searchKnowledge", input: { query: "周报" } })).status, 400);
});

test("a document attachment converts and downloads without a model", async () => {
  const { createMediaAsset } = await import("@/lib/media/storage");
  const { DOCUMENT_ATTACHMENT_TYPES } = await import("@/lib/media/limits");
  const { exportDocument, loadAttachmentDocument } = await import("@/lib/document-processor/service");
  const { documentDownload } = await import("@/lib/document-processor/schema");
  const exportRoute = await import("@/app/api/media/[id]/export/route");
  const { bytes } = await exportDocument({ filename: "方案.docx", content: "# 方案\n\n第一步", syntax: "markdown", format: "docx" });
  const asset = await createMediaAsset({ bytes, mediaType: DOCUMENT_ATTACHMENT_TYPES[1], kind: "attachment", description: "方案.docx" });
  assert.equal((await loadAttachmentDocument(asset.id)).filename, "方案.docx");
  const run = await runRoute.POST(new NextRequest("http://localhost/api/tools/run", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ tool: "convertDocument", input: { attachmentId: asset.id, format: "md" } }) }));
  assert.equal(run.status, 200, await run.clone().text());
  const output = (await run.json()).data;
  assert.equal(output.filename, "方案.md");
  assert.ok(documentDownload(output), "the download card accepts an attachment's copy");
  const download = await exportRoute.GET(new NextRequest(`http://localhost${output.downloadUrl}`, { headers: { cookie: localAccessCookie() } }), { params: Promise.resolve({ id: asset.id }) });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition") ?? "", /\.md/);
  const missing = await exportRoute.GET(new NextRequest(`http://localhost/api/media/${asset.id}/export?format=pdf`, { headers: { cookie: localAccessCookie() } }), { params: Promise.resolve({ id: asset.id }) });
  assert.equal(missing.status, 400);
});

test("every tool states who can reach it, and the lists follow from that", async () => {
  for (const tool of listToolDescriptors()) assert.ok(tool.surface && tool.surface.category, tool.id);
  const user = listToolDescriptors("chat").filter(tool => tool.surface.user).map(tool => tool.id).sort();
  assert.deepEqual(user, ["compactContext", "convertDocument", "createTask", "readDocument", "readWebPage", "saveKnowledgeEntry", "searchKnowledge", "webSearch"]);
  const catalog = await listPublicToolCatalog("chat");
  assert.ok(catalog.some(tool => tool.id === "readPluginSkill"), "tools only the model uses are listed too");
  const calling = catalog.find(tool => tool.id === "toolCalling")!;
  assert.equal(calling.surface.user, null);
  assert.equal(calling.available, true, "a chat model in the library can call tools");
  const settings = await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } });
  const library = (settings.settings as { library: { supportsTools: boolean }[] }).library;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...(settings.settings as object), chat: { model: null, fallback: null } } } });
  assert.equal((await listPublicToolCatalog("chat")).find(tool => tool.id === "toolCalling")!.available, true, "it does not depend on a default being set");
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...(settings.settings as object), chat: { model: null, fallback: null }, library: library.map(model => ({ ...model, supportsTools: false })) } } });
  assert.equal((await listPublicToolCatalog("chat")).find(tool => tool.id === "toolCalling")!.available, false, "no chat model can call tools");
  assert.equal(templateAllowsTool(["runTerminalCommand"], "editProjectFile"), false);
  const legacy = assistantConfigSchema.parse({ name: "Old", instructions: "Use the workspace.", tools: ["runTerminalCommand"] });
  assert.equal(templateAllowsTool(legacy.tools, "editProjectFile"), true);
  assert.equal(templateAllowsTool(["createTask"], "editProjectFile"), false);
  assert.equal(templateAllowsTool([], "compactContext"), true);
  assert.equal(templateAllowsTool([], "webSearch"), false);
});

test("a slash opens the menu only where a word could start", () => {
  assert.deepEqual(slashQuery("/", 1), { query: "", start: 0 });
  assert.deepEqual(slashQuery("/搜", 2), { query: "搜", start: 0 });
  assert.deepEqual(slashQuery("写一段 /to", 7), { query: "to", start: 4 });
  for (const text of ["a/b", "2026/11", "D:/work", "https://x", "//"]) assert.equal(slashQuery(text, text.length), null, text);
  assert.equal(slashQuery("/搜 索", 4), null, "a space ends the word");
  assert.deepEqual(slashQuery("/搜 索", 2), { query: "搜", start: 0 }, "the caret decides, not the end of the text");
  const item = (label: string, description = "") => ({ key: label, group: "tools" as const, label, description, icon: () => null, run: () => {} });
  assert.deepEqual(filterSlashItems([item("转换文档", "把文件变成 Word"), item("Word 助手"), item("其他")], "word").map(row => row.label), ["Word 助手", "转换文档"]);
});

test("chat conversion honors the explicit label language only for the selected source and turn", async t => {
  const { indexDocument } = await import("@/lib/documents/store");
  const { documentDownload } = await import("@/lib/document-processor/schema");
  const source = async (name: string) => (await indexDocument({
    filename: name + ".md", format: "md", byteSize: 48, pages: [{ pageNumber: null, text: "# " + name + "\n\n![用户 Alt](chart.png)" }],
  })).document;
  const selected = await source("报表"), other = await source("附录");
  const choice = { tool: { id: "convertDocument", label: "转换并导出文档" }, document: { id: selected.id, filename: selected.filename }, format: "html", targetLocale: "en-US" };
  const cases = [
    { id: selected.id, language: undefined, expected: "en-US", invocation: choice },
    { id: selected.id, language: "zh-CN", expected: "en-US", invocation: choice },
    { id: other.id, language: "zh-CN", expected: "zh-CN", invocation: choice },
    { id: selected.id, language: "zh-CN", expected: "zh-CN", invocation: undefined },
  ];
  const calls = script(t, cases.flatMap(({ id, language }) => [
    { tool: { name: "convertDocument", input: { documentId: id, format: "html", targetLocale: language } } },
    { text: "Done." },
  ]));
  for (const [index, item] of cases.entries()) {
    const chat = await createChat({ title: "Conversion " + index });
    const response = await post({ chatId: chat.id, messages: [user("convert-" + index, "请处理这份文档", item.invocation)] });
    assert.equal(response.status, 200);
    await wireText(response);
    if (item.invocation) assert.deepEqual(calls[index * 2].tools, ["convertDocument"]);
    const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
    const call = decodePersistedAssistantToolMessage(answer.content)?.tools[0];
    assert.equal(call?.state, "output-available");
    const download = documentDownload(call?.output);
    assert.equal(download?.documentId, item.id);
    assert.equal(download?.targetLocale, item.expected);
    assert.ok(download?.downloadUrl.endsWith("&targetLocale=" + item.expected));
    assert.equal((call?.input as { targetLocale?: string }).targetLocale, item.expected);
  }
});

test("conversion settings follow attached documents without affecting other files or the hidden library picker", async () => {
  const { selectedConversionSchema } = await import("@/lib/chat/invocation");
  const first = crypto.randomUUID(), second = crypto.randomUUID(), image = crypto.randomUUID();
  const message = {
    text: "转换附件", notice: null,
    files: [first, second, image].map(id => ({ url: "/api/media/" + id, mediaType: id === image ? "image/png" : "application/pdf" })),
    invocation: { tool: { id: "convertDocument", label: "转换" }, document: { id: "library", filename: "report.md" }, targetLocale: "en-US" as const },
  };
  const schema = selectedConversionSchema(message)!;
  for (const attachmentId of [first, second]) {
    assert.equal(schema.parse({ attachmentId, format: "html" }).targetLocale, "en-US");
  }
  for (const attachmentId of [image, crypto.randomUUID()]) {
    assert.equal(schema.parse({ attachmentId, format: "html", targetLocale: "zh-CN" }).targetLocale, "zh-CN");
  }
  assert.equal(schema.parse({ documentId: "library", format: "html" }).targetLocale, undefined);
  assert.equal(selectedConversionSchema({ ...message, invocation: { ...message.invocation, targetLocale: undefined } }), undefined);
});

test("attaching a file hides the library choice for this submission without clearing the picker", async () => {
  const { invocationOf, EMPTY_CHOICE } = await import("@/features/chat/use-tools");
  const tools = await listPublicToolCatalog("chat");
  const document = { id: "library", filename: "old-report.md" };
  for (const id of ["convertDocument", "readDocument"]) {
    const tool = tools.find(item => item.id === id)!;
    const choice = { ...EMPTY_CHOICE, tool, document, targetLocale: "en-US" as const };
    const attached = invocationOf(choice, 1)!;
    assert.equal(attached.tool?.id, id);
    assert.equal(attached.document, undefined);
    if (id === "convertDocument") assert.equal(attached.targetLocale, "en-US");
    assert.deepEqual(invocationOf(choice, 0)?.document, document);
  }
});

test("a conversion retry follows only the failed attachments into its new conversation and respects later edits", async t => {
  const { settleConversionDraft } = await import("@/features/chat/use-tools");
  const { ConversationSession, DRAFT_CHAT } = await import("@/features/chat/conversation-session");
  const { createChatTransport } = await import("@/features/chat/api-client");
  const { DesktopChatStorage } = await import("../../electron/chat-storage");
  const { root, remove } = createTempDirectory("ria-conversion-");
  const storage = new DesktopChatStorage(join(root, "chat-storage.db"));
  const browser = globalThis as { window?: unknown };
  const previous = browser.window;
  browser.window = { riaDesktop: { chatStorage: {
    getItem: storage.getItem.bind(storage),
    keys: storage.keys.bind(storage),
    compareAndSet: storage.compareAndSet.bind(storage),
    edit: storage.edit.bind(storage, 1),
    flushEdits: storage.flushEdits.bind(storage, 1),
  } } };
  t.after(() => {
    if (previous === undefined) delete browser.window; else browser.window = previous;
    storage.close();
    remove();
  });
  const open = (id: string) => {
    const session = new ConversationSession(id, createChatTransport(null), { history: "ready" });
    session.hydrate();
    return session;
  };
  const file = (filename: string) => ({ type: "file" as const, filename, mediaType: "application/pdf", url: "/api/media/" + crypto.randomUUID() });
  const done = file("one.pdf"), failed = file("two.pdf");
  const draft = { text: "", attachments: [done, failed] };
  const source = open(DRAFT_CHAT), target = open("first-conversion");
  source.setDraft(draft);
  assert.equal(settleConversionDraft(source, target, draft, [done], true), target.getSnapshot().draft);
  assert.equal(source.hasDraft, false);
  assert.equal(open(DRAFT_CHAT).hasDraft, false);
  assert.deepEqual(open(target.id).getSnapshot().draft.attachments, [failed]);
  assert.equal(settleConversionDraft(target, target, target.getSnapshot().draft, [failed], false), undefined);
  assert.equal(target.hasDraft, false);

  source.setDraft(draft);
  target.setDraft({ text: "Next question", attachments: [] });
  assert.equal(settleConversionDraft(source, target, draft, [done], true), undefined);
  assert.equal(target.getSnapshot().draft.text, "Next question");
  assert.deepEqual(source.getSnapshot().draft.attachments, [failed]);
  const existing = open("existing-conversion");
  existing.setDraft(draft);
  assert.equal(settleConversionDraft(existing, existing, draft, [done], true), existing.getSnapshot().draft);
  assert.deepEqual(existing.getSnapshot().draft.attachments, [failed]);
  const again = { ...done };
  existing.setDraft({ text: "Later", attachments: [done, failed, again] });
  assert.equal(settleConversionDraft(existing, existing, draft, [done], true), undefined);
  assert.deepEqual(existing.getSnapshot().draft, { text: "Later", attachments: [failed, again] });
  const library = open("library-conversion");
  const empty = open("empty");
  assert.equal(settleConversionDraft(empty, library, empty.getSnapshot().draft, [], true), undefined, "unrelated conversations cannot take the retry");
  const next = open("another-conversion");
  assert.equal(settleConversionDraft(source, next, source.getSnapshot().draft, [], true), next.getSnapshot().draft);
  assert.deepEqual(next.getSnapshot().draft.attachments, [failed]);
  assert.equal(settleConversionDraft(source, library, source.getSnapshot().draft, [], true), library.getSnapshot().draft, "a library conversion can retry without attachments");
});

for (const scenario of ["first", "same-chat", "first with matching retry files"] as const) {
  test(`a browser conversion preserves a draft another tab wrote while files were converting (${scenario})`, async t => {
    const { settleConversionDraft } = await import("@/features/chat/use-tools");
    const { ConversationSession, DRAFT_CHAT } = await import("@/features/chat/conversation-session");
    const { createChatTransport } = await import("@/features/chat/api-client");
    const records = new Map<string, string>();
    const browser = globalThis as { window?: unknown };
    const previous = browser.window;
    browser.window = { localStorage: {
      get length() { return records.size; },
      key: (index: number) => [...records.keys()][index] ?? null,
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => { records.set(key, value); },
      removeItem: (key: string) => { records.delete(key); },
    } };
    t.after(() => { if (previous === undefined) delete browser.window; else browser.window = previous; });
    const open = (id: string) => {
      const session = new ConversationSession(id, createChatTransport(null), { history: "ready" });
      session.hydrate();
      return session;
    };
    const file = (filename: string) => ({ type: "file" as const, filename, mediaType: "application/pdf", url: "/api/media/" + crypto.randomUUID() });
    const done = file("converted.pdf"), failed = file("retry.pdf");
    const submitted = { text: "", attachments: [done, failed] };
    const first = scenario !== "same-chat";
    const source = open(first ? DRAFT_CHAT : "existing-conversion");
    const target = first ? open("first-conversion") : source;
    source.setDraft(submitted);
    const operation = await source.beginDirect("conversion", async () => target);
    try {
      const other = open(source.id);
      // Removing the converted file can leave exactly the same files as the
      // retry. The other tab still owns that edit in the original composer.
      const newer = scenario === "first with matching retry files"
        ? { text: "", attachments: other.getSnapshot().draft.attachments.slice(1) }
        : { text: "Next question", attachments: [file("other.pdf")] };
      other.setDraft(newer);
      const before = open(source.id).getSnapshot().draft;
      assert.equal(before.text, newer.text);
      assert.deepEqual(before.attachments, newer.attachments);
      const retry = settleConversionDraft(source, target, submitted, [done], true);
      const reopened = open(source.id).getSnapshot();
      assert.equal(reopened.draft.text, newer.text);
      assert.deepEqual(reopened.draft.attachments, newer.attachments);
      assert.deepEqual(source.getSnapshot().draft.attachments, [failed]);
      assert.equal(source.getSnapshot().draft.text, "");
      if (first) {
        assert.equal(retry, undefined);
        assert.equal(target.hasDraft, false);
        const destination = open(target.id);
        assert.equal(destination.hasDraft, false);
        assert.deepEqual(destination.getSnapshot().queue, []);
      }
    } finally { operation.finish(); }
    if (scenario === "first with matching retry files") {
      // Leaving the new-chat composer after the conversion uses the normal
      // automatic transfer, which must respect the same source ownership.
      const next = open("next-conversation");
      if (source.leaveComposer()) assert.equal(source.moveDraftTo(next), false);
      assert.deepEqual(open(source.id).getSnapshot().draft.attachments, [failed]);
      assert.equal(open(next.id).hasDraft, false);
    }
  });
}

test("chat and saved regeneration ignore a hidden library selection when the message has a document attachment", async t => {
  const { createMediaAsset } = await import("@/lib/media/storage");
  const { wordDocument } = await import("../helpers/document-fixtures");
  const { DOCUMENT_ATTACHMENT_TYPES } = await import("@/lib/media/limits");
  const { encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
  const { documentDownload } = await import("@/lib/document-processor/schema");
  const asset = await createMediaAsset({ bytes: await wordDocument("Attached copy"), mediaType: DOCUMENT_ATTACHMENT_TYPES[1], kind: "attachment", description: "new.docx" });
  const file = { url: "/api/media/" + asset.id, mediaType: asset.mediaType, filename: "new.docx" };
  const hidden = { id: "hidden-library", filename: "obsolete.md" };
  const convert = { tool: { id: "convertDocument", label: "转换" }, format: "html" as const, targetLocale: "en-US" as const, document: hidden };
  const read = { tool: { id: "readDocument", label: "读取" }, document: hidden };
  const calls = script(t, [
    { text: "Read." },
    { tool: { name: "convertDocument", input: { attachmentId: asset.id, format: "html", targetLocale: "zh-CN" } } },
    { text: "Converted." },
  ]);
  const chat = await createChat({ title: "Read attachment" });
  const request = user("read", "Open this", read);
  request.parts.push({ type: "file", ...file });
  await wireText(await post({ chatId: chat.id, messages: [request] }));
  assert.ok(calls[0].tools.length > 1, "the attachment is already in context and does not force a library read");
  const saved = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "user" } });
  assert.deepEqual(decodePersistedUserMessage(saved.content)?.invocation, { tool: read.tool });

  // An older client saved both sources even though only the attachment was visible.
  const prior = await createChat({ title: "Regenerate conversion" });
  const content = encodePersistedUserMessage({ type: "user-message", text: "Convert this", files: [file], invocation: convert });
  await db.message.create({ data: { chatId: prior.id, role: "user", clientMessageId: "prior", content } });
  assert.equal(decodePersistedUserMessage(content)?.invocation?.document, undefined);
  const replay = await post({ chatId: prior.id, storedHistory: true, trigger: "regenerate-message", messages: [user("prior", "Convert this")] });
  assert.equal(replay.status, 200);
  await wireText(replay);
  assert.deepEqual(calls[1].tools, ["convertDocument"]);
  for (const call of calls.slice(0, 2)) {
    assert.ok(call.prompt.includes(asset.id));
    assert.doesNotMatch(call.prompt, /hidden-library|obsolete\.md/);
  }
  const answer = await db.message.findFirstOrThrow({ where: { chatId: prior.id, role: "assistant" } });
  const download = documentDownload(decodePersistedAssistantToolMessage(answer.content)?.tools[0].output);
  assert.equal(download?.attachmentId, asset.id);
  assert.equal(download?.targetLocale, "en-US");
});
