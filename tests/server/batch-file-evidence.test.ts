import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { convertToModelMessages, type UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { applyBatchEdit, bindBatchEdit } = await import("@/lib/project-files/batch-edit");
const { readProjectFile } = await import("@/lib/project-files/service");
const { contentHash } = await import("@/lib/project-files/text");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { buildChatContext } = await import("@/lib/chat/context");
const { filesSeen, storedFromSummary, storedSummary } = await import("@/lib/chat/model-context");
const { EMPTY_SUMMARY_STATE, foldIntoState, toolCallsIn } = await import("@/lib/chat/compaction-state");
const { commitTurnFold, keepRestoredContext } = await import("@/lib/chat/summary");
const { changedFiles, restoredContext } = await import("@/lib/chat/compaction-restore");

after(async () => {
  await db.$disconnect();
  cleanup();
});

test("a partial batch carries only published versions through history replay and a saved summary", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-batch-evidence-")));
  const { id: grantId } = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grantId);
    assert.equal(dirname(root), await realpath(tmpdir()));
    assert.ok(basename(root).startsWith("ria-batch-evidence-"));
    await rm(root, { recursive: true, force: true });
  });
  const chat = await db.chat.create({ data: { title: "File versions", workspaceGrantId: grantId } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update files" } });
  const source = join(root, "code.txt"), other = join(root, "other.txt");
  await writeFile(source, "before\r\n");
  await writeFile(other, "before\n");
  const read = { grantId, path: source, startLine: 1, lineCount: 1 };
  const before = await readProjectFile(read);
  const batch = await bindBatchEdit({ grantId, changes: [
    { path: "code.txt", expectedHash: before.hash, content: "after\n" },
    { path: "new.txt", content: "a".repeat(9000) },
    { path: "other.txt", expectedHash: contentHash(await readFile(other)), content: "proposed\n" },
    { path: "later.txt", content: "never written" },
  ] });
  let interfered = false;
  const output = await applyBatchEdit(batch, { chatId: chat.id, runId: run.id, recordProgress: async progress => {
    if (!interfered && (progress as typeof output).items[1].outcome === "written") {
      interfered = true;
      await writeFile(other, "user save\n");
    }
  } });
  assert.deepEqual(output.items.map(item => item.outcome), ["written", "written", "needs-check", "not-run"]);
  const expected = new Map([["code.txt", contentHash(await readFile(source))], ["new.txt", contentHash(await readFile(join(root, "new.txt")))]]);
  assert.deepEqual(output.fileChanges.files.map(file => [file.path, file.after?.hash]), [...expected]);
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Partial.", tools: [
    { toolCallId: "read", toolName: "readProjectFile", state: "output-available", input: read, output: before },
    { toolCallId: "batch", toolName: "editProjectFiles", state: "output-available", input: batch, output },
  ] });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", content } });
  const { messages } = buildChatContext((await storedFromSummary(chat.id)).messages, { toolRecords: {} });
  const live = filesSeen(undefined, messages, grantId);
  assert.deepEqual(live, expected);
  assert.equal(await changedFiles({ seen: live, grantId }), "");
  const toolCalls = toolCallsIn(await convertToModelMessages(messages));
  assert.ok("excerpt" in (toolCalls[1].input as object), "a large edit no longer has a structured input");
  assert.ok(await commitTurnFold({ chatId: chat.id, expected: null, historyRevision: chat.historyRevision,
    summary: "Partial batch", modelId: "test", change: { toolCalls, calls: ["read", "batch"] } }));
  await db.$disconnect();
  const summary = await storedSummary(chat.id);
  assert.ok(summary);
  const reloaded = filesSeen(summary.state, [], grantId);
  assert.deepEqual(reloaded, expected);
  assert.equal(await changedFiles({ seen: reloaded, grantId }), "");
  await writeFile(source, "later user save\r\n");
  for (const seen of [live, reloaded]) {
    const changes = await changedFiles({ seen, grantId });
    assert.match(changes, /code\.txt \(changed\)/);
    assert.doesNotMatch(changes, /new\.txt|other\.txt|later\.txt/);
  }
  const restored = await restoredContext({ state: summary.state, inUse: new Set(), workspaceId: grantId,
    allowFiles: true, allowSkills: false, inputTokens: 100_000 });
  assert.match(restored.text, /later user save/);
  assert.ok(await keepRestoredContext({ chatId: chat.id, expected: summary.summary, seen: restored.seen,
    restored: { version: 1, workspaceId: grantId, text: restored.text } }));
  const current = filesSeen((await storedSummary(chat.id))?.state, messages, grantId);
  assert.equal(current.get("code.txt"), contentHash(await readFile(source)), "covered calls cannot replace a later restored version");
  assert.equal(await changedFiles({ seen: current, grantId }), "");
});

test("reused tool call identities keep each file paired with the version actually read", () => {
  const messages = ["a.ts", "b.ts"].flatMap(path => [
    { role: "assistant" as const, content: [{ type: "tool-call" as const, toolName: "readProjectFile", toolCallId: "same", input: { grantId: "workspace", path } }] },
    { role: "tool" as const, content: [{ type: "tool-result" as const, toolName: "readProjectFile", toolCallId: "same", output: { type: "json" as const, value: { path, hash: "hash-" + path } } }] },
  ]);
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: toolCallsIn(messages) });
  assert.deepEqual(state.files.map(file => [file.path, file.hash]), [["a.ts", "hash-a.ts"], ["b.ts", "hash-b.ts"]]);
});

test("legacy batch writes invalidate old reads without inferring versions from approval previews", () => {
  const input = { grantId: "workspace", binding: { files: [{ path: "a", afterHash: "preview" }] } };
  const output = { items: [{ path: "a", outcome: "written" }, { path: "b", outcome: "needs-check" }] };
  const prior = { ...EMPTY_SUMMARY_STATE, files: ["a", "b"].map(path => ({ grantId: "workspace", path, hash: "before" })) };
  const messages: UIMessage[] = [{ id: "old", role: "assistant", parts: [
    { type: "tool-editProjectFiles", toolCallId: "batch", state: "output-available", input, output },
  ] }];
  const state = foldIntoState(prior, { toolCalls: [{ toolName: "editProjectFiles", input, output }] });
  assert.deepEqual(state.files.at(-1), { grantId: "workspace", path: "a" });
  assert.deepEqual(filesSeen(state, [], "workspace"), new Map([["b", "before"]]));
  assert.deepEqual(filesSeen(prior, messages, "workspace"), filesSeen(state, [], "workspace"));
  assert.equal(filesSeen(prior, messages, "another").size, 0);
});
