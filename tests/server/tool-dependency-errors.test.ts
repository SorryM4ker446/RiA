import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF } from "../helpers/model-library";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
after(async () => { await db.$disconnect(); cleanup(); });

function blockImport(t: TestContext, dependency: string) {
  const blocked = t.mock.fn(() => { throw new Error("private component path"); });
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === dependency || specifier.startsWith(dependency + "/")) blocked();
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  return blocked;
}

function localFailure(error: unknown) {
  assert.ok(error instanceof Error && "code" in error);
  assert.equal(error.code, "INTERNAL_ERROR");
  assert.doesNotMatch(error.message, /private component path/);
  return true;
}

test("a missing local MCP client leaves the last successful connection check intact", async t => {
  const blocked = blockImport(t, "@modelcontextprotocol/sdk");
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const { saveExtension, testExtension } = await import("@/lib/extensions/store");
  const row = await saveExtension({ name: "Notes", config: { type: "mcp-http", url: "https://example.invalid/mcp" } });
  const where = { id: row.id };
  const verified = {
    revision: row.revision, enabled: true, testedRevision: row.revision, testId: null, lastError: null,
    lastTestAt: new Date("2025-01-01T00:00:00Z"),
    tools: [{ name: "note", description: "Read a note", inputSchema: { type: "object" }, enabled: true, alwaysLoad: false }],
  };
  await db.extension.update({ where, data: verified });
  await assert.rejects(testExtension(row.id, row.revision), localFailure);
  assert.ok(blocked.mock.callCount() > 0);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await db.extension.findUniqueOrThrow({ where, select: {
    revision: true, enabled: true, testedRevision: true, testId: true, lastError: true, lastTestAt: true, tools: true,
  } }), verified);

  // An actual failed probe still invalidates the connection.
  const http = await saveExtension({ name: "Remote", config: {
    type: "http", url: "https://example.invalid/notes", method: "POST", description: "Notes", inputSchema: { type: "object" },
  } });
  const remote = { id: http.id };
  await db.extension.update({ where: remote, data: verified });
  await assert.rejects(testExtension(http.id, http.revision), { code: "UPSTREAM_FAILED" });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(await db.extension.findUniqueOrThrow({ where: remote, select: {
    enabled: true, testedRevision: true, testId: true,
  } }), { enabled: false, testedRevision: null, testId: null });
});

test("an unavailable archive reader is distinct from invalid user content", async t => {
  const blocked = blockImport(t, "jszip");
  const { readTable, tableRange } = await import("@/lib/project-files/table");
  const { exportDocument } = await import("@/lib/document-processor/service");
  const text = { filename: "Notes", content: "Hello", syntax: "plain" };
  await readTable(Buffer.from("name,count\nnotes,3"), "csv", tableRange.parse({}));
  await exportDocument({ ...text, format: "txt" });
  assert.equal(blocked.mock.callCount(), 0);
  await assert.rejects(readTable(Buffer.alloc(0), "xlsx", tableRange.parse({})), localFailure);
  await assert.rejects(exportDocument({ ...text, format: "docx" }), localFailure);
  assert.ok(blocked.mock.callCount() > 0);
});

test("an unavailable subagent executor settles once without saving a private module path", async t => {
  const { startSubagent, onSubagentFinished, stopSubagent } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Review" } });
  const blocked = blockImport(t, "./task");
  const finished = t.mock.fn();
  t.after(onSubagentFinished(finished));
  const child = await startSubagent({ chatId, title: "Review", task: "Read notes", background: false,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
  const outcome = await child.outcome;
  assert.equal(blocked.mock.callCount(), 1);
  assert.equal(finished.mock.callCount(), 1);
  assert.equal(stopSubagent(chatId, child.id), false);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.toolCalls, 0);
  assert.ok(outcome.error);
  assert.doesNotMatch(outcome.error, /private component path/);
  const row = await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } });
  assert.ok(row.finishedAt);
  assert.equal(row.status, outcome.status);
  assert.equal(row.error, outcome.error);
});

test("a missing tool component cannot expose the loader error to the model", async t => {
  const blocked = blockImport(t, "@/lib/web/page-reader");
  const { getToolDescriptor } = await import("@/tools/builtins");
  const { executeRegisteredTool } = await import("@/tools/execution");
  const reader = getToolDescriptor("readWebPage")!;
  await assert.rejects(executeRegisteredTool(reader, { url: "https://example.invalid" }, { trigger: "auto" }), localFailure);
  assert.equal(blocked.mock.callCount(), 1);
});
