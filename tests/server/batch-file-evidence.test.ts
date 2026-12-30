import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { convertToModelMessages, type UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { applyBatchEdit, bindBatchEdit } = await import("@/lib/project-files/batch-edit");
const { applyProjectEdit, bindProjectEdit, readProjectFile } = await import("@/lib/project-files/service");
const { contentHash } = await import("@/lib/project-files/text");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { buildChatContext } = await import("@/lib/chat/context");
const { filesSeen, storedFromSummary, storedSummary } = await import("@/lib/chat/model-context");
const { EMPTY_SUMMARY_STATE, foldIntoState, readSummaryState, toolCallsIn } = await import("@/lib/chat/compaction-state");
const { commitTurnFold, keepRestoredContext } = await import("@/lib/chat/summary");
const { changedFiles, restoredContext } = await import("@/lib/chat/compaction-restore");

after(async () => {
  await db.$disconnect();
  cleanup();
});

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-batch-evidence-")));
  const { id: grantId } = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grantId);
    assert.equal(dirname(root), await realpath(tmpdir()));
    assert.ok(basename(root).startsWith("ria-batch-evidence-"));
    await rm(root, { recursive: true, force: true });
  });
  return { root, grantId };
}

test("a partial batch carries only published versions through history replay and a saved summary", async t => {
  const { root, grantId } = await workspace(t);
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
  const expected = new Map<string, { hash: string; version: string }>();
  for (const path of ["code.txt", "new.txt"]) {
    const { version } = await readProjectFile({ ...read, path });
    assert.ok(version);
    expected.set(path, { hash: contentHash(await readFile(join(root, path))), version });
  }
  assert.deepEqual(output.fileChanges.files.map(file => [file.path, { hash: file.after?.hash, version: file.after?.version }]), [...expected]);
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
  assert.match(restored, /code\.txt/);
  assert.ok(restored.includes(expected.get("code.txt")!.hash));
  assert.doesNotMatch(restored, /later user save/);
  assert.ok(await keepRestoredContext({ chatId: chat.id, expected: summary.summary,
    restored: { version: 2, workspaceId: grantId, text: restored } }));
  const current = filesSeen((await storedSummary(chat.id))?.state, messages, grantId);
  assert.deepEqual(current, expected, "restoring references does not count as observing a user's later save");
  assert.match(await changedFiles({ seen: current, grantId }), /code\.txt \(changed\)/);
});

test("change hints after reads and single edits use metadata without reopening current or legacy files", async t => {
  const { root, grantId } = await workspace(t);
  const path = "notes.txt", file = join(root, path);
  const input = { grantId, path, startLine: 1, lineCount: 2 };
  await writeFile(file, "first");
  const before = await readProjectFile(input);
  const edit = await bindProjectEdit({ grantId, path, expectedHash: before.hash, content: "final" });
  const saved = await applyProjectEdit(edit);
  const read = { toolName: "readProjectFile", input, output: before };
  const write = { toolName: "editProjectFile", input: edit, output: saved };
  const prior = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [read] });
  const state = foldIntoState(prior, { toolCalls: [write] });
  const seen = filesSeen(state, [], grantId);
  assert.ok(before.version && saved.version && before.version !== saved.version);
  assert.deepEqual(seen.get(path), { hash: saved.hash, version: saved.version });
  assert.match(await changedFiles({ seen: filesSeen(prior, [], grantId), grantId }), /notes\.txt \(changed\)/);
  const legacy = readSummaryState(JSON.stringify({ files: [{ grantId, path, hash: saved.hash }],
    restored: { version: 1, workspaceId: grantId, text: "old snapshot with contents" } }));
  assert.equal(legacy.restored, undefined);
  const opened = t.mock.method(fs, "open"), reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    assert.equal((await readProjectFile(input)).version, saved.version);
    assert.ok(opened.mock.calls.some(call => call.arguments[0] === file));
    opened.mock.resetCalls();
    reads.mock.resetCalls();
    assert.equal(await changedFiles({ seen, grantId }), "");
    assert.match(await changedFiles({ seen: filesSeen(legacy, [], grantId), grantId }), /notes\.txt \(version unverified\)/);
    await rename(file, join(root, "previous.txt"));
    await writeFile(file, "other");
    assert.match(await changedFiles({ seen, grantId }), /notes\.txt \(changed\)/);
    const reference = await restoredContext({ state, inUse: new Set(), workspaceId: grantId, allowFiles: true, allowSkills: false, inputTokens: 100_000 });
    assert.match(reference, /notes\.txt/);
    assert.doesNotMatch(reference, /other/);
    assert.equal(opened.mock.calls.some(call => call.arguments[0] === file), false);
    assert.equal(reads.mock.calls.some(call => call.arguments[0] === file), false);
    await assert.rejects(changedFiles({ seen, grantId, signal: AbortSignal.abort() }), { name: "AbortError" });
  } finally {
    opened.mock.restore();
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(readProjectFile({ ...input, expectedHash: saved.hash }), { code: "CONFLICT" });
});

test("a long single-file edit keeps its published version when history shortens the input", async t => {
  const { root, grantId } = await workspace(t);
  const path = "large.txt", file = join(root, path);
  await writeFile(file, "before");
  const input = { grantId, path, startLine: 1, lineCount: 1 };
  const before = await readProjectFile(input);
  const edit = await bindProjectEdit({ grantId, path, expectedHash: before.hash, content: "line\n".repeat(2_000) });
  const saved = await applyProjectEdit(edit);
  const { messages } = buildChatContext([{ id: "reply", role: "assistant", parts: [
    { type: "tool-readProjectFile", toolCallId: "read", state: "output-available", input, output: before },
    { type: "tool-editProjectFile", toolCallId: "edit", state: "output-available", input: edit, output: saved },
  ] }], { toolRecords: {} });
  const toolCalls = toolCallsIn(await convertToModelMessages(messages));
  assert.ok("excerpt" in (toolCalls[1].input as object));
  const live = filesSeen(undefined, messages, grantId);
  const folded = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls });
  assert.match(folded.log.join("\n"), /edited: large\.txt/);
  assert.deepEqual(live.get(path), { hash: saved.hash, version: saved.version });
  assert.deepEqual(filesSeen(folded, [], grantId), live);
  assert.equal(filesSeen(undefined, messages, "different").size, 0);
  assert.equal(await changedFiles({ seen: live, grantId }), "");
  await writeFile(file, "user change");
  assert.match(await changedFiles({ seen: live, grantId }), /large\.txt \(changed\)/);
  await revokeGrant(grantId);
  assert.equal(await changedFiles({ seen: live, grantId }), "");
});

test("failed and conflicting file receipts cannot replace an earlier observation during replay or folding", async () => {
  const input = { grantId: "workspace", path: "source.txt" };
  const receipt = { ...input, hash: "unconfirmed", version: "unconfirmed" };
  const prior = { ...EMPTY_SUMMARY_STATE, files: [{ ...input, hash: "original" }] };
  for (const output of [{ ...receipt, grantId: "different" }, { ...receipt, status: "conflict" }, { ...receipt, skipped: true }]) {
    const messages: UIMessage[] = [{ id: "retry", role: "assistant", parts: [
      { type: "tool-editProjectFile", toolCallId: "retry", state: "output-available", input, output },
    ] }];
    assert.deepEqual(filesSeen(prior, messages, input.grantId), filesSeen(prior, [], input.grantId));
    const toolCalls = toolCallsIn(await convertToModelMessages(messages));
    const folded = foldIntoState(prior, { toolCalls });
    assert.deepEqual(folded.files, prior.files);
    assert.doesNotMatch(folded.log.join("\n"), /edited: source\.txt/);
  }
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
  assert.deepEqual(filesSeen(state, [], "workspace"), new Map([["b", { hash: "before" }]]));
  assert.deepEqual(filesSeen(prior, messages, "workspace"), filesSeen(state, [], "workspace"));
  assert.equal(filesSeen(prior, messages, "another").size, 0);
});
