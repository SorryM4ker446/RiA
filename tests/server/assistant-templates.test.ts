import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { migrationNames } from "../helpers/legacy-workspace";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { saveAssistant, listAssistants, restoreDefaultAssistants } = await import("@/lib/assistants/store");
const { DEFAULT_ASSISTANTS } = await import("@/lib/assistants/defaults");
const { assistantConfigSchema, defaultRetrievalPolicy, readAssistantSnapshot } = await import("@/lib/assistants/schema");
const { createChat } = await import("@/lib/chat/store");
const { updateConversation } = await import("@/lib/conversations/mutations");
const { createChatToolSet } = await import("@/tools/catalog");
const { indexDocument } = await import("@/lib/documents/store");
const { decodeDocumentScope } = await import("@/lib/documents/scope");
const { conversationCollections } = await import("@/lib/conversations/document-scope");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { createAccountBackup, readBackupManifest } = await import("@/lib/backups/archive");
const { openBackup } = await import("@/lib/backups/files");
const { restoreAccountBackup } = await import("@/lib/backups/restore");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const { executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");
const routes = { root: await import("@/app/api/assistants/route"), item: await import("@/app/api/assistants/[id]/route"), defaults: await import("@/app/api/assistants/defaults/route"), chat: await import("@/app/api/chat/route"), tool: await import("@/app/api/tools/run/route") };
let cookie: string;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (path: string, method = "GET", body?: unknown, auth = cookie, headers = {}) => new NextRequest(`http://localhost${path}`, { method, headers: { cookie: auth, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const config = (extra = {}) => assistantConfigSchema.parse({ name: "财务助理", instructions: "Only apply documented financial rules. Preserve exceptions.", tools: [], collections: ["财务"], usesMemory: false, ...extra });
let migrated: { id: string; config: unknown; revision: number }[] = [];
before(async () => { migrated = await db.assistantTemplate.findMany({ select: { id: true, config: true, revision: true } }); });
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {}); t.mock.method(console, "warn", () => {});
  globalThis.__riaRateLimitStore?.clear(); cookie = localAccessCookie(); resetProviderState();
  await db.chat.deleteMany({}); await db.assistantTemplate.deleteMany({}); await db.memory.deleteMany({}); await db.knowledgeDocument.deleteMany({}); await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db); process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  // Every test starts from the current defaults.
  await restoreDefaultAssistants();
});
after(async () => { await db.$disconnect(); cleanup(); });

test("the migration writes the defaults exactly as they are defined", () => {
  const expected = DEFAULT_ASSISTANTS.map(template => ({ id: template.id, config: template.config, revision: template.revision }));
  // The migrated rows still hold the original retrieval settings. The app ignores them.
  const read = migrated.map(row => ({ ...row, config: JSON.parse(JSON.stringify(assistantConfigSchema.parse(row.config))) }));
  assert.ok(migrated.every(row => "retrieval" in (row.config as object)));
  assert.deepEqual(read.sort((a, b) => a.id.localeCompare(b.id)), [...expected].sort((a, b) => a.id.localeCompare(b.id)));
});

test("a maximum-size legacy template and snapshot can be saved after enabling explicit workspace file tools", () => {
  const tools = ["runTerminalCommand", ...Array.from({ length: 63 }, (_, index) => `fixtureTool${index}`)];
  const legacy = { name: "Legacy tools", instructions: "Keep the configured tools.", tools };
  const migrated = assistantConfigSchema.parse(legacy);
  assert.equal(migrated.workspaceFileToolsExplicit, true);
  assert.deepEqual(migrated.tools, [...tools, "readProjectFile", "editProjectFile"]);
  assert.deepEqual(assistantConfigSchema.parse(migrated), migrated);
  const snapshot = { ...legacy, templateId: "legacy", templateRevision: 1 };
  assert.deepEqual(readAssistantSnapshot(snapshot)?.tools, migrated.tools);
  const oversized = [...tools, "extraTool"];
  assert.equal(assistantConfigSchema.safeParse({ ...legacy, tools: oversized }).success, false);
  assert.throws(() => readAssistantSnapshot({ ...snapshot, tools: oversized }));
  const explicit = { ...legacy, workspaceFileToolsExplicit: true, tools: oversized };
  assert.deepEqual(assistantConfigSchema.parse(explicit).tools, oversized);
});

test("upgrading built-in instructions preserves user-edited templates, deletions and conversation snapshots", () => {
  const migration = "20261129100000_builtin_assistant_instructions";
  const sql = (name: string) => readFileSync(new URL(`../../src/db/migrations/${name}/migration.sql`, import.meta.url), "utf8");
  const sqlite = new DatabaseSync(":memory:");
  try {
    for (const name of migrationNames().filter(name => name < migration)) sqlite.exec(sql(name));
    const templates = () => sqlite.prepare("SELECT id, config, revision FROM assistant_templates ORDER BY id").all();
    const oldKnowledge = templates().find(row => row.id === "builtin_knowledge")!;
    const snapshot = JSON.stringify({ ...JSON.parse(String(oldKnowledge.config)), templateId: oldKnowledge.id, templateRevision: oldKnowledge.revision });
    sqlite.prepare("INSERT INTO chats (id, title, assistantConfig, updatedAt) VALUES ('existing', 'Existing chat', ?, 0)").run(snapshot);
    sqlite.exec(`UPDATE assistant_templates SET config = json_set(config, '$.name', 'Edited writing'), revision = revision + 1 WHERE id = 'builtin_writing';
      DELETE FROM assistant_templates WHERE id = 'builtin_research';`);
    const edited = templates().find(row => row.id === "builtin_writing");

    sqlite.exec(sql(migration));
    const updated = templates();
    for (const id of ["builtin_knowledge", "builtin_coding"]) {
      const row = updated.find(item => item.id === id)!;
      const expected = DEFAULT_ASSISTANTS.find(item => item.id === id)!;
      assert.equal(row.revision, expected.revision);
      assert.equal(JSON.stringify(assistantConfigSchema.parse(JSON.parse(String(row.config)))), JSON.stringify(expected.config));
    }
    assert.deepEqual(updated.find(row => row.id === "builtin_writing"), edited);
    assert.equal(updated.some(row => row.id === "builtin_research"), false);
    assert.equal(sqlite.prepare("SELECT assistantConfig FROM chats WHERE id = 'existing'").get()?.assistantConfig, snapshot);
    sqlite.exec(sql(migration));
    assert.deepEqual(templates(), updated);
  } finally { sqlite.close(); }
});

test("default templates can be edited, deleted and restored, and custom updates reject stale revisions", async () => {
  const all = await listAssistants(); assert.deepEqual(all.map(item => item.id), DEFAULT_ASSISTANTS.map(item => item.id)); assert.ok(all.every(item => item.builtin));
  const writing = all.find(item => item.id === "builtin_writing")!;
  const edited = await routes.item.PATCH(request("/api/assistants/builtin_writing", "PATCH", { revision: writing.revision, config: config({ name: "我的写作助理" }) }), context("builtin_writing"));
  assert.equal(edited.status, 200);
  const coding = all.find(item => item.id === "builtin_coding")!;
  assert.equal((await routes.item.DELETE(request(`/api/assistants/builtin_coding?confirm=true&revision=${coding.revision}`, "DELETE"), context("builtin_coding"))).status, 200);
  assert.deepEqual((await listAssistants()).map(item => item.id), ["builtin_knowledge", "builtin_writing", "builtin_research"]);
  // Restoring puts back what was deleted and leaves the edited default as it is.
  const restored = await (await routes.defaults.POST(request("/api/assistants/defaults", "POST"))).json();
  assert.deepEqual(restored.restored, ["builtin_coding"]);
  assert.equal(restored.data.find((item: { id: string }) => item.id === "builtin_writing").config.name, "我的写作助理");
  assert.equal(restored.data.find((item: { id: string }) => item.id === "builtin_coding").config.instructions, coding.config.instructions);
  await db.assistantTemplate.deleteMany({ where: { id: { startsWith: "builtin_" } } });
  const saved = await saveAssistant(config());
  const updated = await saveAssistant(config({ name: "新版财务助理" }), saved.id, 1);
  assert.equal(updated.revision, 2);
  await assert.rejects(saveAssistant(config(), saved.id, 1), /模板已被/);
  assert.equal((await routes.item.DELETE(request(`/api/assistants/${saved.id}?confirm=true&revision=1`, "DELETE"), context(saved.id))).status, 409);
  assert.equal(await db.assistantTemplate.count(), 1);
});

test("template APIs enforce local access, input bounds, supported tools and confirmation", async () => {
  assert.equal((await routes.root.GET(request("/api/assistants", "GET", undefined, ""))).status, 401);
  assert.equal((await routes.root.POST(request("/api/assistants", "POST", config(), cookie, { origin: "https://invalid.example" }))).status, 403);
  for (const value of [{ ...config(), tools: ["unknownTool"] }, { ...config(), tools: ["searchKnowledge", "searchKnowledge"] }]) {
    assert.equal((await routes.root.POST(request("/api/assistants", "POST", value))).status, 400);
  }
  const saved = await saveAssistant(config());
  assert.equal((await routes.item.DELETE(request(`/api/assistants/${saved.id}`, "DELETE", { revision: 1 }), context(saved.id))).status, 400);
  assert.equal(await db.assistantTemplate.count({ where: { id: saved.id } }), 1);
});

test("applying a template stores an immutable snapshot and atomically applies scope and memory policy", async () => {
  const saved = await saveAssistant(config());
  const chat = await createChat({ title: "财务", assistantTemplateId: saved.id });
  assert.equal(chat.ephemeral, true); assert.deepEqual(conversationCollections(chat), ["财务"], "the template decides what it searches");
  await saveAssistant(config({ instructions: "New instructions", collections: ["医疗"], usesMemory: true }), saved.id, 1);
  assert.equal(readAssistantSnapshot((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).assistantConfig)?.templateRevision, 1);
  const updated = await updateConversation(chat.id, { assistantTemplateId: saved.id });
  assert.equal(updated.assistantConfig?.templateRevision, 2); assert.equal(updated.ephemeral, false); assert.deepEqual(decodeDocumentScope(updated.documentScope), ["医疗"]);
  await db.assistantTemplate.delete({ where: { id: saved.id } });
  assert.equal(readAssistantSnapshot((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).assistantConfig)?.instructions, "New instructions");
  const removed = await updateConversation(chat.id, { assistantTemplateId: null });
  assert.equal(removed.assistantConfig, null); assert.deepEqual(decodeDocumentScope(removed.documentScope), [], "with the template gone, nothing narrows the search");
});

test("an idempotent conversation creation preserves its applied snapshot", async () => {
  const chat = await createChat({ chatId: "fixed-chat", assistantTemplateId: "builtin_writing" });
  const repeated = await createChat({ chatId: chat.id, assistantTemplateId: "builtin_research" });
  assert.deepEqual(repeated.assistantConfig, chat.assistantConfig);
});

test("updated built-in agent guidance preserves old snapshots until the user reapplies the template", async () => {
  const templates = await listAssistants();
  const coding = templates.find(template => template.id === "builtin_coding")!;
  const research = templates.find(template => template.id === "builtin_research")!;
  assert.equal(coding.revision, 5);
  assert.equal(research.revision, 4);
  assert.match(coding.config.instructions, /checks that exercise the affected behavior/);
  // How the terminal is used, approval modes included, is in the system prompt whenever the terminal is offered.
  assert.doesNotMatch(coding.config.instructions, /terminalApprovalMode|runTerminalCommand/);
  assert.doesNotMatch(coding.config.instructions, /obtain approval for every terminal command/);
  const knowledge = templates.find(template => template.id === "builtin_knowledge")!;
  assert.equal(knowledge.revision, 4);
  assert.match(knowledge.config.instructions, /When the question depends on the user's materials, search their knowledge base/);
  assert.doesNotMatch(knowledge.config.instructions, /evidence sent with the request/, "nothing reaches the model unless it searches");
  // Citing and preserving evidence is a system rule; the template does not repeat it.
  assert.doesNotMatch(knowledge.config.instructions, /conditions, exceptions/);
  assert.match(research.config.instructions, /prefer original sources/);
  assert.doesNotMatch(research.config.instructions, /Disclose missing or unavailable searches/);
  const oldSnapshot = { ...research.config, instructions: "Older research instructions", templateId: research.id, templateRevision: 1 };
  const chat = await db.chat.create({ data: { title: research.config.name, assistantConfig: oldSnapshot } });
  assert.equal(readAssistantSnapshot((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).assistantConfig)?.instructions, oldSnapshot.instructions);
  const reapplied = await updateConversation(chat.id, { assistantTemplateId: research.id });
  assert.equal(reapplied.assistantConfig?.templateRevision, research.revision);
  assert.equal(reapplied.assistantConfig?.instructions, research.config.instructions);
  assert.deepEqual(reapplied.assistantConfig?.tools, oldSnapshot.tools);
});

test("template changes update default conversation titles and preserve independently named conversations", async () => {
  const chat = await createChat({ assistantTemplateId: "builtin_knowledge" });
  assert.equal(chat.title, "知识问答助理");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_writing" })).title, "写作助理");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_coding" })).title, "代码助理");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: null })).title, "New Chat");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_research" })).title, "资料研究助理");
  await updateConversation(chat.id, { title: "自己的研究主题" });
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_writing" })).title, "自己的研究主题");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: null })).title, "自己的研究主题");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_coding", title: "指定标题" })).title, "指定标题");
});

test("updating a renamed template follows the previous snapshot name without rewriting custom conversation names", async () => {
  const saved = await saveAssistant(config());
  const chat = await createChat({ assistantTemplateId: saved.id });
  await saveAssistant(config({ name: "新版财务助理" }), saved.id, 1);
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: saved.id })).title, "新版财务助理");
  await updateConversation(chat.id, { title: "财务核对记录" });
  await saveAssistant(config({ name: "第三版财务助理" }), saved.id, 2);
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: saved.id })).title, "财务核对记录");
});

test("empty tool restrictions disable tools and the direct route cannot bypass the conversation policy", async () => {
  assert.deepEqual(await createChatToolSet({ toolIds: [] }), {});
  const allowed = await createChatToolSet({ toolIds: ["searchKnowledge"] }); assert.deepEqual(Object.keys(allowed), ["searchKnowledge", "extractMemory", "readConversationHistory", "updatePlan", "askUser"], "compacting context is not the model's to call; the model's own underlying tools come with any tool");
  const chat = await createChat({ assistantTemplateId: "builtin_writing" });
  const response = await routes.tool.POST(request("/api/tools/run", "POST", { tool: "createTask", input: { title: "Must not write", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }, chatId: chat.id }));
  assert.equal(response.status, 400); assert.equal(await db.scheduledJob.count({ where: { title: "Must not write" } }), 0);
});

test("chat uses template instructions without memory, forbidden tools or added knowledge text", async () => {
  const saved = await saveAssistant(config());
  const chat = await createChat({ assistantTemplateId: saved.id });
  for (const collection of ["财务", "医疗"]) await indexDocument({ filename: `${collection}.txt`, collection, format: "txt", byteSize: 100, pages: [{ pageNumber: null, text: collection === "财务" ? "费用核销时限为十个工作日。" : "费用核销的医疗机密不应读取。" }] });
  await db.memory.create({ data: { key: "费用核销", value: "私有记忆不应读取", confirmed: true } });
  const response = await routes.chat.POST(request("/api/chat", "POST", { chatId: chat.id, messages: [{ id: "user-turn", role: "user", parts: [{ type: "text", text: "费用核销时限" }] }] }));
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  const call = languageModel.doStreamCalls.at(-1)!;
  const prompt = JSON.stringify(call.prompt); assert.match(prompt, /Only apply documented financial rules/); assert.doesNotMatch(prompt, /医疗机密|私有记忆/); assert.ok(!call.tools?.length);
});

test("each built-in adds only its own instructions to a regular chat request", async () => {
  for (const template of DEFAULT_ASSISTANTS) {
    const chat = await createChat({ assistantTemplateId: template.id });
    const response = await routes.chat.POST(request("/api/chat", "POST", { chatId: chat.id, messages: [
      { id: "user-turn", role: "user", parts: [{ type: "text", text: "Give me one short name for a fictional town." }] },
    ] }));
    assert.equal(response.status, 200);
    await response.text();
    const call = languageModel.doStreamCalls.at(-1)!;
    const system = call.prompt.flatMap(message => message.role === "system" ? [message.content] : []).join("\n");
    assert.equal(system.split(template.config.instructions).length, 2);
    assert.doesNotMatch(system, /fictional town/);
    for (const other of DEFAULT_ASSISTANTS.filter(item => item.id !== template.id)) assert.ok(!system.includes(other.config.instructions));
    assert.ok(call.tools?.some(tool => tool.type === "function" && tool.name === "searchKnowledge"));
  }
});

test("bound models reject client overrides and removed models cannot be used by templates", async () => {
  const prefs = await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } });
  const model = (prefs.settings as { chat: { model: { providerId: string; modelId: string } } }).chat.model;
  const saved = await saveAssistant(config({ model })); const chat = await createChat({ assistantTemplateId: saved.id });
  const response = await routes.chat.POST(request("/api/chat", "POST", { chatId: chat.id, model: { providerId: "deepseek", modelId: "deepseek-chat" }, messages: [{ id: "override", role: "user", parts: [{ type: "text", text: "Hello" }] }] }));
  assert.equal(response.status, 400); assert.equal(await db.message.count({ where: { chatId: chat.id } }), 0);
  await db.workspacePreference.deleteMany({});
  await assert.rejects(updateConversation(chat.id, { assistantTemplateId: saved.id }), /模板绑定的模型已移除/);
});

test("retrieval settings a template saved earlier are read without error and no longer apply", async () => {
  // Templates once carried their own threshold and evidence sizes; searches now use one default.
  const legacy = { ...config(), retrieval: { maxSources: 1, contextChars: 1200, semanticThreshold: 0.8 } };
  const created = await routes.root.POST(request("/api/assistants", "POST", legacy));
  assert.equal(created.status, 201);
  const id = (await created.json()).data.id as string;
  assert.equal("retrieval" in ((await db.assistantTemplate.findUniqueOrThrow({ where: { id } })).config as object), false, "a new save leaves it out");
  await db.assistantTemplate.update({ where: { id }, data: { config: legacy } });
  const listed = (await listAssistants()).find(item => item.id === id)!;
  assert.equal(listed.config.retrieval, undefined, "a row stored with it still reads");
  assert.equal(readAssistantSnapshot({ ...legacy, templateId: id, templateRevision: 1 })?.retrieval, undefined, "and so does a conversation's copy");
});

test("a permitted knowledge call uses the conversation's collections and the default evidence policy", async () => {
  const saved = await saveAssistant(config({ tools: ["searchKnowledge"] }));
  for (const collection of ["财务", "医疗"]) await indexDocument({ filename: `${collection}.txt`, collection, format: "txt", byteSize: 100, pages: [{ pageNumber: null, text: `费用核销 ${collection} 规则，应当保留票据。` }] });
  const { output } = await executeRegisteredTool(getToolDescriptor("searchKnowledge")!, { query: "费用核销", topK: 8 }, { trigger: "manual", documentCollections: ["财务"] });
  assert.equal(output.results.length, 1); assert.equal(output.results[0].reference.collection, "财务");
  assert.deepEqual(output.diagnostics.policy, defaultRetrievalPolicy);
  assert.equal(await db.memory.count(), 0);
});

test("backup restore preserves templates and deleted-template snapshots, remaps custom identities and keeps the defaults'", async () => {
  const saved = await saveAssistant(config());
  const chat = await createChat({ title: "备份快照", assistantTemplateId: saved.id });
  const deleted = await saveAssistant(config({ name: "已删除模板" }));
  await createChat({ title: "独立快照", assistantTemplateId: deleted.id }); await db.assistantTemplate.delete({ where: { id: deleted.id } });
  await createChat({ chatId: "default-template-snapshot", title: "内置快照", assistantTemplateId: "builtin_writing" });
  const backup = await createAccountBackup(); const archive = await openBackup(backup.id);
  try { const { manifest } = await readBackupManifest(archive); assert.equal(manifest.assistantTemplates.length, 1 + DEFAULT_ASSISTANTS.length); assert.equal(manifest.chats.length, 3); } finally { await archive.close(); }
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const template = await db.assistantTemplate.findFirstOrThrow({ where: { NOT: { id: { startsWith: "builtin_" } } } }); assert.notEqual(template.id, saved.id);
  assert.deepEqual((await listAssistants()).filter(item => item.builtin).map(item => item.id), DEFAULT_ASSISTANTS.map(item => item.id));
  const restored = await db.chat.findFirstOrThrow({ where: { title: chat.title } });
  assert.equal(readAssistantSnapshot(restored.assistantConfig)?.templateId, template.id);
  assert.equal(readAssistantSnapshot((await db.chat.findFirstOrThrow({ where: { title: "独立快照" } })).assistantConfig)?.name, "已删除模板");
  assert.equal(readAssistantSnapshot((await db.chat.findFirstOrThrow({ where: { title: "内置快照" } })).assistantConfig)?.templateId, "builtin_writing");
});

test("auto titles follow the localized template and manual titles survive even when equal to a translated name", async () => {
  const chat = await createChat({ assistantTemplateId: "builtin_writing", templateLocale: "en-US" });
  assert.equal(chat.title, "Writing assistant");
  const switched = await updateConversation(chat.id, { assistantTemplateId: "builtin_coding", templateLocale: "en-US" });
  assert.equal(switched.title, "Coding assistant");
  assert.equal(switched.assistantConfig?.name, "代码助理");
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_writing", templateLocale: "zh-CN" })).title, "写作助理");
  await updateConversation(chat.id, { title: "Writing assistant" });
  assert.equal((await updateConversation(chat.id, { assistantTemplateId: "builtin_coding", templateLocale: "en-US" })).title, "Writing assistant");
});
