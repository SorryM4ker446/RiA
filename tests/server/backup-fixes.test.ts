import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { testPng } from "../helpers/model-provider";

const cleanup = createTestDatabase();
const { db } = await import("@/db");

const archive = await import("@/lib/backups/archive");
const files = await import("@/lib/backups/files");
const storage = await import("@/lib/media/storage");
const { restoreAccountBackup } = await import("@/lib/backups/restore");
const { exportBackupCopy, listBackupExports } = await import("@/lib/backups/exports");
const { exclusiveDataOperation, protectDataOperation, retainDataOperation } = await import("@/lib/server/data-operations");
const { createTask } = await import("@/lib/scheduler/jobs");
const { runDueTask } = await import("@/lib/scheduler/runner");
const uploadRoute = await import("@/app/api/backups/import/[id]/route");
const beginRoute = await import("@/lib/backups/imports");

const HOUR = 60 * 60 * 1000;
let cookie: string;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const chunk = (id: string, offset: number, body: Buffer) =>
  new NextRequest(`http://localhost/api/backups/import/${id}?offset=${offset}`, {
    method: "PUT",
    headers: { cookie, "content-type": "application/octet-stream" },
    body: new Uint8Array(body)
  });

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  globalThis.__riaRateLimitStore?.clear();
  cookie = localAccessCookie();
  for (const file of await files.listBackupFiles()) await files.removeBackupFile(file.id, file.extension);
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.chatTag.deleteMany({});
  await db.memory.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.knowledgeDocument.deleteMany({});
  await db.documentChunk.deleteMany({});
  await db.documentChunkSearch.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.messageMedia.deleteMany({});
  await db.mediaGenerationInput.deleteMany({});
  await db.modelRequest.deleteMany({});
  await db.modelCallDay.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.appNotice.deleteMany({});
  await db.directoryGrant.deleteMany({});
  await db.backupExport.deleteMany({});
});

after(async () => {
  await db.$disconnect();
  cleanup();
});

test("portable restore keeps task conversations' effective memory settings when their task links are dropped", async () => {
  for (const usesMemory of [true, false]) {
    await db.chat.create({ data: {
      title: String(usesMemory), ephemeral: usesMemory,
      scheduledJobs: { create: { kind: "prompt", timeZone: "UTC", usesMemory } },
    } });
  }
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  for (const usesMemory of [true, false]) {
    const chat = await db.chat.findFirstOrThrow({ where: { title: String(usesMemory) }, include: { scheduledJobs: true } });
    assert.equal(chat.scheduledJobs.length, 0);
    assert.equal(chat.ephemeral, !usesMemory);
  }
});

test("portable messages drop local execution and usage links without rewriting tool results", async () => {
  const { ASSISTANT_TOOL_MESSAGE_PREFIX: prefix } = await import("@/lib/ai/ui-message");
  const reply = {
    type: "assistant-tool-message", text: "kept answer", modelLabel: "provider/model",
    tools: [{ toolName: "external", toolCallId: "call", state: "output-available", output: { runId: "external-job", usageId: "external-ref" } }],
  };
  const current = prefix + JSON.stringify(reply);
  const previous = prefix + JSON.stringify({ ...reply, runId: "local", runIds: ["first", "local"], usageId: "local-usage" });
  await db.chat.create({ data: { title: "executions", messages: { create: { role: "assistant", content: previous } } } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  const file = await files.openBackup(backup.id);
  const { manifest } = await archive.readBackupManifest(file).finally(() => file.close());
  const archived = manifest.chats[0].messages[0].content;
  assert.equal((await db.message.findFirstOrThrow()).content, previous);

  // Restore a manifest from a build that still exported local links.
  manifest.chats[0].messages[0].content = previous;
  const bytes = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(44);
  header.write("RIAB0001");
  header.writeUInt32BE(bytes.length, 8);
  createHash("sha256").update(bytes).digest().copy(header, 12);
  await writeFile(await files.backupFile(backup.id), Buffer.concat([header, bytes]));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = (await db.message.findFirstOrThrow()).content;
  assert.deepEqual({ archived, restored }, { archived: current, restored: current });
});

test("portable restore interrupts pending model calls and retains local daily allowances", async () => {
  await seed();
  await db.modelRequest.create({ data: { requestId: "pending-request", mode: "chat", source: "summary", modelId: "fixture", status: "pending", durationMs: 0, costSource: "unknown", estimatedUsd: 0.01 } });
  await db.modelRequest.create({ data: { requestId: "child", usageId: "local-only", mode: "chat", source: "agent", modelId: "fixture", status: "success", durationMs: 1, costSource: "provider", costUsd: 0.002 } });
  await db.modelCallDay.create({ data: { day: "2026-10-05:Asia/Shanghai", calls: 3, estimatedUsd: 0.03 } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const child = await db.modelRequest.findFirstOrThrow({ where: { source: "agent" } });
  assert.equal(child.usageId, null);
  assert.equal(child.costUsd, 0.002);
  const row = await db.modelRequest.findFirstOrThrow({ where: { source: "summary" } });
  assert.equal(row.source, "summary"); assert.equal(row.status, "interrupted"); assert.equal(row.costUsd, null); assert.equal(row.estimatedUsd, 0.01);
  assert.equal((await db.modelCallDay.findUniqueOrThrow({ where: { day: "2026-10-05:Asia/Shanghai" } })).calls, 3);
});

test("portable restore keeps memory extraction and topic costs separate from earlier internal calls", async () => {
  const calls = [
    { requestId: "extraction", source: "memory-extraction", costSource: "provider", costUsd: 0.002 },
    { requestId: "legacy", source: "tool", costSource: "provider", costUsd: 0 },
    { requestId: "topics", source: "memory-topics", costSource: "configured", costUsd: 0.001 },
    { requestId: "unpriced", source: "memory-topics", costSource: "unknown", costUsd: null },
  ];
  await db.modelRequest.createMany({ data: calls.map(call => ({ ...call, mode: "chat", modelId: "fixture", status: "success", durationMs: 1 })) });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await db.modelRequest.deleteMany({});
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.deepEqual(await db.modelRequest.findMany({
    select: { requestId: true, source: true, costSource: true, costUsd: true },
    orderBy: { requestId: "asc" },
  }), calls);
});

/** One conversation with a message, plus a media asset referenced by it. */
async function seed() {
  const chat = await db.chat.create({ data: { title: "Live workspace", tags: { create: { label: "keep" } } } });
  const message = await db.message.create({ data: { chatId: chat.id, role: "user", content: "before the backup" } });
  const asset = await storage.createMediaAsset({ bytes: testPng, mediaType: "image/png", kind: "attachment" });
  await db.messageMedia.create({ data: { messageId: message.id, assetId: asset.id } });
  return { chat, message, asset };
}

// --- a summary pointer survives the id remap ----------------------------------

test("MEMORY.md and what a conversation sent travel with a backup, and a restore replaces the document", async () => {
  const original = await seed();
  const asked = new Date(2026, 10, 2);
  await db.chat.update({ where: { id: original.chat.id }, data: { memoryExtractedAt: asked } });
  const sent = await db.message.create({ data: { chatId: original.chat.id, role: "user", content: "with context", requestContext: JSON.stringify(["a block"]) } });
  await db.memoryDocument.create({ data: { id: "local", content: "# MEMORY\n\n## About the user\n- Kept.\n", revision: 4, deletedRevision: 2, topics: JSON.stringify([{ id: "t", title: "Sorted", summary: "s", notes: ["Kept."], updatedAt: "2026-11-05T00:00:00.000Z" }]) } });

  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await db.memoryDocument.update({ where: { id: "local" }, data: { content: "changed after the backup", revision: 9 } });
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));

  const document = await db.memoryDocument.findUniqueOrThrow({ where: { id: "local" } });
  assert.match(document.content, /Kept/);
  assert.equal(document.revision, 4);
  assert.equal(document.deletedRevision, 2);
  assert.match(document.topics, /Sorted/, "how the notes are sorted comes back with them");
  const restored = await db.chat.findFirstOrThrow({ where: {}, include: { messages: true } });
  assert.equal(restored.memoryExtractedAt?.getTime(), asked.getTime());
  assert.equal(restored.messages.find(message => message.content === sent.content)?.requestContext, JSON.stringify(["a block"]));

  // A backup from before there was a document leaves none, and still restores.
  await db.memoryDocument.deleteMany({});
  const without = await exclusiveDataOperation(() => archive.createAccountBackup());
  await db.memoryDocument.create({ data: { id: "local", content: "current", revision: 1 } });
  await exclusiveDataOperation(() => restoreAccountBackup(without.id));
  assert.equal(await db.memoryDocument.count(), 0);
});

test("restore rewrites the chat summary pointer onto the message it now covers", async () => {
  const original = await seed();
  const covered = await db.message.create({ data: { chatId: original.chat.id, role: "assistant", content: "covered by the summary" } });
  await db.chat.update({
    where: { id: original.chat.id },
    data: { summary: "Earlier turns, folded in.", summaryUpToMessageId: covered.id, summaryModelId: "openrouter:test/model", summaryRevision: 0 }
  });

  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));

  const restored = await db.chat.findFirstOrThrow({ where: {}, include: { messages: true, tags: true } });
  assert.notEqual(restored.id, original.chat.id, "the restore renumbers the conversation");
  const coveredAgain = restored.messages.find((message) => message.content === "covered by the summary");
  // Before the fix this was copied straight from the archive, so it named a
  // message row that had been deleted: the coverage note offered an id the
  // reader could never find, and the next summary started the conversation over.
  assert.equal(restored.summaryUpToMessageId, coveredAgain?.id, "the pointer names the restored message, not the archived id");
  assert.equal(restored.summary, "Earlier turns, folded in.");
  assert.equal(restored.summaryModelId, "openrouter:test/model");
  assert.equal(restored.createdAt.getTime(), original.chat.createdAt.getTime(), "timestamps travel with the row");
  assert.deepEqual(restored.tags.map((tag) => tag.label), ["keep"]);
  assert.equal(await db.messageMedia.count({ where: { assetId: restored.summaryUpToMessageId } }), 0);
  assert.equal((await db.messageMedia.count({ where: {} })), 1, "the attachment reference is remapped too");
});

test("a conversation with no summary does not gain a coverage pointer", async () => {
  const original = await seed();
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.chat.findFirstOrThrow({ where: {} });
  assert.notEqual(restored.id, original.chat.id);
  assert.equal(restored.summaryUpToMessageId, null);
});

test("restored summary excerpts resolve to the original question and applied update in conversation order", async () => {
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { readSummaryState } = await import("@/lib/chat/compaction-state");
  const { lookupConversationHistory } = await import("@/lib/chat/history-lookup");
  const createdAt = new Date(1000);
  const question = "Draft the release notes.", change = "Keep only user-facing changes.";
  const reply = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Done.", tools: [],
    steering: [{ id: crypto.randomUUID(), state: "applied", text: change, started: [] }],
  });
  const history = [{ messageId: "m0", text: question }, { messageId: "m1", appliedUserUpdate: 1, text: change }];
  const contents = [question, reply, ...Array.from({ length: 8 }, (_, i) => `Later message ${i}`)];
  await db.chat.create({ data: {
    title: "Revisions", summary: "Drafted.", summaryRevision: 0, summaryUpToMessageId: "m1",
    summaryState: JSON.stringify({ userHistory: history, calls: ["m0"] }),
    messages: { create: contents.map((content, index) => ({
      id: `m${index}`, createdAt, role: index % 2 ? "assistant" as const : "user" as const, content,
    })).reverse() },
  } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.chat.findFirstOrThrow({ include: { messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
  const state = readSummaryState(restored.summaryState);
  assert.ok(state.userHistory);
  assert.deepEqual(state.calls, ["m0"], "tool call IDs are independent of message IDs");
  const [first, update] = state.userHistory;
  const request = await lookupConversationHistory(restored.id, { messageId: first.messageId });
  assert.ok("text" in request && request.text === question);
  const response = await lookupConversationHistory(restored.id, { messageId: update.messageId });
  assert.ok("appliedUserUpdates" in response && response.appliedUserUpdates?.[update.appliedUserUpdate! - 1] === change);
  assert.equal(update.messageId, restored.summaryUpToMessageId);
  assert.deepEqual(restored.messages.map(row => row.content), contents);
});

// --- pausing is part of the restore, not a step after it ---------------------

test("a restore that cannot pause its schedules leaves the live workspace alone", async () => {
  const original = await seed();
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await db.chat.update({ where: { id: original.chat.id }, data: { title: "Edited since the backup" } });
  await db.scheduledJob.create({ data: { kind: "scheduledBackup", enabled: true, timeZone: "UTC", cron: "0 9 * * *", nextRunAt: new Date(Date.now() + HOUR) } });

  // The pause used to run after the rows it describes had already been replaced
  // and committed, so this failure left a restored workspace whose schedules
  // were still live while the call reported the whole restore as failed.
  await db.$executeRawUnsafe("CREATE TRIGGER reject_pause BEFORE UPDATE ON scheduled_jobs WHEN OLD.\"enabled\" = 1 BEGIN SELECT RAISE(ABORT, 'Synthetic pause failure'); END");
  try {
    await assert.rejects(exclusiveDataOperation(() => restoreAccountBackup(backup.id)));
  } finally {
    await db.$executeRawUnsafe("DROP TRIGGER reject_pause");
  }

  const live = await db.chat.findUnique({ where: { id: original.chat.id } });
  assert.ok(live, "the live conversation still exists: the destructive step rolled back with the pause");
  assert.equal(live.title, "Edited since the backup", "and it still holds the user's live edits");
  assert.equal((await db.message.count({ where: { chatId: original.chat.id } })), 1);
  assert.equal((await db.scheduledJob.findFirstOrThrow({ where: { kind: "scheduledBackup" } })).enabled, true, "a restore that did not happen pauses nothing");
  // The safety backup taken before the attempt is still there to restore from.
  assert.ok((await files.listBackupFiles()).filter((file) => file.extension === "riab").length >= 1);
});

test("a completed restore pauses schedules and grants in the same commit and reports the counts", async () => {
  const { chat } = await seed();
  const waiting = await db.scheduledJob.create({ data: { kind: "prompt", enabled: false, timeZone: "UTC",
    chatId: chat.id, lastStatus: "waiting_approval" } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await db.scheduledJob.create({ data: { kind: "scheduledBackup", enabled: true, timeZone: "UTC", cron: "0 9 * * *", nextRunAt: new Date(Date.now() + HOUR) } });
  await db.scheduledJob.create({ data: { kind: "backupReminder", enabled: false, timeZone: "UTC", cron: "0 9 * * *", nextRunAt: new Date(Date.now() + HOUR) } });
  const grant = await db.directoryGrant.create({ data: { label: "Documents", path: "C:/Users/someone/Documents", realPath: "C:/Users/someone/Documents" } });

  const result = await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.equal(result.restored, true);
  assert.equal(result.pausedSchedules, 1, "only the schedule that was running is reported as paused");
  assert.equal(result.revokedDirectoryGrants, 1);
  assert.deepEqual(await db.scheduledJob.findUniqueOrThrow({ where: { id: waiting.id }, select: { lastStatus: true, chatId: true } }),
    { lastStatus: "approval_closed", chatId: null });
  assert.equal((await db.scheduledJob.findFirstOrThrow({ where: { kind: "scheduledBackup" } })).enabled, false);
  assert.equal((await db.scheduledJob.findFirstOrThrow({ where: { kind: "backupReminder" } })).enabled, false, "an already-off schedule stays off");
  assert.equal(await db.directoryGrant.count({ where: { id: grant.id } }), 0, "a withdrawn grant is removed, not kept");
});

// --- pruning old backups is background work, not an exclusive operation -----

test("pruning old backups keeps serving requests and stays out of a backup's or restore's way", async () => {
  const { maintainBackups } = await import("@/lib/backups/maintenance");
  const old = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await utimes(await files.backupFile(old.id), new Date(0), new Date(0));
  const kept = async () => (await files.listBackupFiles()).some(file => file.id === old.id);

  // Skipped while a backup or restore holds the workspace; the next tick retries.
  await exclusiveDataOperation(async () => {
    await assert.rejects(maintainBackups());
  });
  assert.equal(await kept(), true);

  // Started 30 seconds after launch, it used to turn every request away as
  // "backup or restore in progress" for as long as it ran. A restore still waits.
  const route = protectDataOperation(async () => Response.json({ ok: true }));
  const pruning = maintainBackups();
  const restore = exclusiveDataOperation(async () => {});
  const request = route(new NextRequest("http://localhost/api/terminal/files/resolve", { headers: { cookie } }));
  await assert.rejects(restore, /仍有请求/);
  assert.equal((await request).status, 200);
  await pruning;
  assert.equal(await kept(), false);
  await exclusiveDataOperation(async () => {});
});

// --- a scheduled backup is a reader, not an exclusive operation ---------------

test("a conversation in progress no longer costs the user the scheduled backup", async () => {
  let open!: ReadableStreamDefaultController<Uint8Array>;
  const streaming = protectDataOperation(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            open = controller;
            controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
          }
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      )
  );
  const response = await streaming(new NextRequest("http://localhost/api/chat", { headers: { cookie } }));

  await createTask({ kind: "scheduledBackup", title: "Backup", enabled: true, cron: "0 9 * * *", timeZone: "UTC" });
  await db.scheduledJob.updateMany({ data: { nextRunAt: new Date(Date.now() - HOUR) } });

  // `protectDataOperation` holds the read for the whole turn, so the exclusive
  // lock the run used to ask for was refused here — and because a failed run is
  // marked done until its next turn, the day's backup was simply lost with a
  // "backup-failed" notice the user could not act on.
  const run = await runDueTask(new Date());
  open.close();
  await response.text();

  assert.equal(run?.outcome.status, "succeeded", `the backup ran: ${JSON.stringify(run?.outcome)}`);
  assert.equal((await files.listBackupFiles()).filter((file) => file.extension === "riab").length, 1);
  assert.equal(await db.appNotice.count({ where: { title: "backup-failed" } }), 0);
  assert.equal((await db.scheduledJob.findFirstOrThrow({ where: { kind: "scheduledBackup" } })).lastStatus, "done");
});

test("the read a scheduled backup takes still excludes a restore in both directions", async () => {
  // A restore in flight must refuse to start once a backup is reading, and a
  // backup must refuse to start while a restore is replacing the workspace.
  const release = retainDataOperation();
  try {
    await assert.rejects(exclusiveDataOperation(async () => {}), /仍有请求/);
  } finally {
    release();
  }
  await exclusiveDataOperation(async () => {
    assert.throws(() => retainDataOperation(), /备份或恢复/);
  });
  // Released again, so nothing downstream inherits a held gate.
  await exclusiveDataOperation(async () => {});
});

// --- an interrupted import neither holds the gate nor looks complete ----------

test("an import that fails after claiming exclusivity releases the gate and stays un-restorable", async () => {
  const started = await beginRoute.beginBackupImport(50);
  const rejected = await uploadRoute.PUT(chunk(started.id, 0, Buffer.alloc(51)), context(started.id));
  assert.equal(rejected.status, 413, "the oversized chunk is refused");
  // The gate is released by the same `finally` that runs on the throwing path,
  // so one bad chunk cannot leave the workspace locked against every later
  // request until the process restarts.
  await exclusiveDataOperation(async () => {});

  const accepted = await uploadRoute.PUT(chunk(started.id, 0, Buffer.alloc(20)), context(started.id));
  assert.equal(accepted.status, 200, "the import resumes from the offset it was left at");
  const finished = await uploadRoute.POST(
    new NextRequest(`http://localhost/api/backups/import/${started.id}`, { method: "POST", headers: { cookie, "content-type": "application/json" } }),
    context(started.id)
  );
  assert.equal(finished.status, 409, "a half-written upload is not a restorable backup");
  assert.equal((await files.listBackupFiles()).some((file) => file.extension === "riab"), false);

  await uploadRoute.DELETE(new NextRequest(`http://localhost/api/backups/import/${started.id}`, { method: "DELETE", headers: { cookie } }), context(started.id));
  await exclusiveDataOperation(async () => {});
});

// --- a failed export leaves nothing where the user was told to trust ----------

test("an export that cannot be written leaves no file and no record at the destination", async () => {
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-export-fail-")));
  try {
    // A destination whose directory does not exist is the ordinary Windows
    // failure: a removable drive that is gone, a folder the user deleted while
    // the dialog was open.
    const target = join(root, "missing-folder", `${backup.id}.riab`);
    await assert.rejects(() => exportBackupCopy(backup.id, target));

    assert.equal(existsSync(join(root, "missing-folder")), false, "nothing was created on the way to the destination");
    assert.deepEqual(readdirSync(root), [], "no partial or mislabeled artifact is left behind");
    assert.deepEqual(await listBackupExports(), [], "a copy that was never written is not recorded as one");

    // A destination that does work produces a complete file and a record.
    const good = join(root, `${backup.id}.riab`);
    const exported = await exportBackupCopy(backup.id, good);
    assert.equal(existsSync(good), true);
    assert.equal(exported.byteSize, (await files.listBackupFiles()).find((file) => file.id === backup.id)!.bytes);
    assert.equal((await listBackupExports()).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("restoring a summary without a valid history revision discards compression and preserves original messages", async () => {
  const original = await seed();
  await db.chat.update({ where: { id: original.chat.id }, data: { summary: "Unverified older summary", summaryUpToMessageId: original.message.id, summaryModelId: "openrouter:test/model", summaryRevision: null } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup());
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.chat.findFirstOrThrow({ include: { messages: true } });
  assert.equal(restored.summary, null); assert.equal(restored.summaryUpToMessageId, null); assert.equal(restored.summaryRevision, null);
  assert.ok(restored.messages.some(message => message.content === "before the backup"));
});

test("a reconnect during replacement only advertises the version available after release", async () => {
  const { GET } = await import("@/app/api/conversations/events/route");
  const { recordWorkspaceVersion, workspaceVersion } = await import("@/lib/server/workspace-version");
  const version = crypto.randomUUID();
  const reader = await exclusiveDataOperation(async () => {
    const response = await GET(new NextRequest("http://localhost/api/conversations/events", { headers: { cookie } }));
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal(await workspaceVersion(), "original");
    await db.$transaction(tx => recordWorkspaceVersion(tx, version));
    return reader;
  });
  try {
    const event = new TextDecoder().decode((await reader.read()).value);
    assert.match(event, /^event: ready/);
    assert.ok(event.includes(version), event);
  } finally { await reader.cancel(); }
});

test("a restored workspace can import immediately despite a previous unfinished upload", async () => {
  const backup = await archive.createAccountBackup();
  const staged = await beginRoute.beginBackupImport(64);
  let next;
  try {
    await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
    next = await beginRoute.beginBackupImport(64);
    assert.notEqual(next.id, staged.id);
    await assert.rejects(beginRoute.cancelBackupImport(staged.id), { code: "NOT_FOUND" });
    assert.ok(!(await files.listBackupFiles()).some(file => file.id === staged.id));
  } finally {
    await beginRoute.cancelBackupImport((next ?? staged).id);
  }
});
