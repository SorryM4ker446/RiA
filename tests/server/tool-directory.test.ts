import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createTestDatabase } from "../helpers/database";

test("validation, template saves and catalog reads leave tool execution unloaded", async t => {
  const cleanup = createTestDatabase();
  const loaded = new Set<string>();
  let zipLoaded = false;
  let mcpLoaded = false;
  const source = new URL("../../src/", import.meta.url).href;
  const observer = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith(source)) loaded.add(url.slice(source.length));
      if (url.includes("/node_modules/jszip/")) zipLoaded = true;
      if (url.includes("modelcontextprotocol/sdk/")) mcpLoaded = true;
      return nextLoad(url, context);
    },
  });
  t.after(() => observer.deregister());
  const { identifierSchema } = await import("@/lib/server/identifier");
  assert.ok(identifierSchema.safeParse("item-1").success);
  assert.equal(loaded.has("tools/specs.ts"), false);
  const { builtinIds, getBuiltinSpec } = await import("@/tools/specs");
  assert.equal(loaded.has("db/index.ts"), false);
  assert.equal(loaded.has("tools/directory.ts"), false);

  const { db } = await import("@/db");
  t.after(async () => { await db.$disconnect(); cleanup(); });
  await import("@/app/api/activity/events/[id]/route");
  await import("@/app/api/notices/[id]/route");
  await import("@/lib/media/request-schemas");
  assert.equal(loaded.has("lib/server/request-schemas.ts"), false);
  await import("@/lib/server/request-schemas");
  await import("@/lib/chat/request");
  await import("@/app/api/tools/route");
  await import("@/app/api/conversations/route");
  await import("@/app/api/directory-grants/[id]/route");
  const { listPublicToolCatalog, resolveToolListing } = await import("@/tools/directory");
  const { saveAssistant } = await import("@/lib/assistants/store");
  const { assistantConfigSchema } = await import("@/lib/assistants/schema");
  const template = (id: string) => assistantConfigSchema.parse({ name: "Notes", instructions: "Read notes.", tools: [id] });
  await saveAssistant(template("runTerminalCommand"));
  await assert.rejects(saveAssistant(template("constructor")), { code: "VALIDATION_ERROR" });
  for (const name of ["constructor", "toString", "__proto__"]) {
    assert.equal(getBuiltinSpec(name), null);
    assert.equal(await resolveToolListing(name), null);
  }

  const grant = await db.directoryGrant.create({ data: { label: "Fixture", path: "folder", realPath: "folder" } });
  const catalog = await listPublicToolCatalog("chat");
  assert.deepEqual(catalog.map(item => item.id), ["toolCalling", ...builtinIds("chat")]);
  assert.equal(catalog.find(item => item.id === "runTerminalCommand")?.available, true);
  await db.directoryGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
  const refreshed = await listPublicToolCatalog("chat");
  assert.equal(refreshed.find(item => item.id === "runTerminalCommand")?.available, false);
  assert.equal(refreshed.find(item => item.id === "editProjectFile")?.available, false);
  assert.deepEqual([
    "tools/builtins.ts", "tools/registry.ts", "tools/execution.ts", "lib/agents/task.ts", "lib/chat/stream.ts",
    "lib/terminal/runtime.ts", "lib/extensions/transport.ts", "lib/documents/parser.ts", "lib/project-files/service.ts",
  ].filter(file => loaded.has(file)), []);

  const { getToolDescriptor, listToolDescriptors } = await import("@/tools/builtins");
  assert.ok(loaded.has("tools/builtins.ts"));
  assert.equal(getToolDescriptor("constructor"), null);
  const descriptors = listToolDescriptors("chat");
  assert.deepEqual(descriptors.map(tool => tool.id), builtinIds("chat"));
  for (const descriptor of descriptors) {
    const item = catalog.find(tool => tool.id === descriptor.id);
    assert.ok(item);
    assert.equal(descriptor, getToolDescriptor(descriptor.id));
    assert.equal(descriptor.inputSchema, getBuiltinSpec(descriptor.id)?.inputSchema);
    assert.equal(item.requiresApproval, Boolean(descriptor.requiresApproval));
    assert.equal(item.surface, descriptor.surface);
  }

  // Even the first chat has no need for an archive reader until a tool
  // actually encounters a ZIP-based format.
  await import("@/app/api/chat/route");
  assert.equal(mcpLoaded, false);
  const { exportDocument } = await import("@/lib/document-processor/service");
  const { readTable } = await import("@/lib/project-files/table");
  const { tableRange } = await import("@/lib/project-files/inputs/file");
  const text = { filename: "Notes", content: "Hello", syntax: "plain" };
  await exportDocument({ ...text, format: "txt" });
  await readTable(Buffer.from("name,count\nnotes,3"), "csv", tableRange.parse({}));
  assert.equal(zipLoaded, false);
  const word = await exportDocument({ ...text, format: "docx" });
  assert.equal(zipLoaded, true);
  assert.equal(Buffer.from(word.bytes).toString("ascii", 0, 2), "PK");
});

test("HTTP works without MCP and cancelling the first MCP load never opens a connection", async t => {
  const controller = new AbortController();
  const observer = registerHooks({
    load(url, context, nextLoad) {
      if (url.includes("modelcontextprotocol/sdk/")) controller.abort();
      return nextLoad(url, context);
    },
  });
  t.after(() => observer.deregister());
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(init?.method ?? "GET");
    return new Response(null, { status: 204 });
  });
  const { probeConnection } = await import("@/lib/extensions/transport");
  const url = "https://example.invalid/service";
  await probeConnection({ type: "http", url, method: "POST", description: "Notes", inputSchema: { type: "object" } }, {}, controller.signal);
  assert.equal(controller.signal.aborted, false);
  assert.deepEqual(requests, ["HEAD"]);
  await assert.rejects(probeConnection({ type: "mcp-http", url }, {}, controller.signal), error => error === controller.signal.reason);
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(requests, ["HEAD"]);
});
