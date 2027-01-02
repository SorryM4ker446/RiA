import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";
import { scannedPdf } from "../helpers/document-fixtures";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const route = await import("@/app/api/chat/route");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { collectEditedFiles } = await import("@/lib/terminal/file-change-summary");
const { contentHash } = await import("@/lib/project-files/text");
const { saveAssistant } = await import("@/lib/assistants/store");
const { assistantConfigSchema } = await import("@/lib/assistants/schema");
const { createChat } = await import("@/lib/chat/store");
const roots: string[] = [];
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => {
  for (const grant of await db.directoryGrant.findMany({ where: { revokedAt: null } })) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (dirname(root) !== realpathSync.native(tmpdir()) || !basename(root).startsWith("ria-edit-chat-")) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});
const ui = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const request = (body: unknown) => new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) });
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };

test("a queued model call cannot submit the previous workspace after a switch even without project instructions", async t => {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  t.after(compactionsSettled);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  const { id: chatId } = await db.chat.create({ data: { title: "Project", workspaceGrantId: grant.id } });
  let checked = false;
  const sent = t.mock.method(languageModel, "doStream");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, {
    ...options, beforeSubmit: async () => {
      checked = true;
      await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
      await options?.beforeSubmit?.();
    },
  });
  const response = await route.POST(request({ chatId, messages: [ui("inspect", "Check this workspace.")] }));
  await response.text();
  assert.equal(checked, true);
  assert.equal(sent.mock.callCount(), 0);
  assert.equal((await db.agentRun.findFirstOrThrow({ where: { chatId } })).status, "failed");
});

for (const format of ["png", "svg"] as const) test(`a local ${format} needs a fresh read for follow-up pixels and an unchanged original for an edit`, async t => {
  const { loadRecordedImage } = await import("@/lib/project-files/image-reference");
  const { runGenerateImage } = await import("@/tools/definitions/generate-image");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const name = `diagram.${format}`;
  const path = join(root, name);
  const diagram = (background: string) => format === "svg"
    ? Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4">
        <style>.status { fill: ${background} }</style>
        <rect class="status" width="4" height="4"/>
        <rect class="status" x="2" width="2" height="4" style="fill: #dd5522"/>
      </svg>`)
    : sharp({ create: { width: 4, height: 4, channels: 3, background } }).png().toBuffer();
  const source = await diagram("#113355");
  writeFileSync(path, source);
  const grant = await createGrant({ path: root });
  const chat = await db.chat.create({ data: { title: "Local image", workspaceGrantId: grant.id, approvalRule: "full" } });
  const calls: string[] = [];
  let readId = "inspect-diagram";
  t.mock.method(languageModel, "doStream", async options => {
    calls.push(JSON.stringify(options.prompt, function(key, value: unknown) {
      const original = this[key] as unknown;
      return original instanceof Uint8Array ? Buffer.from(original).toString("base64") : value;
    }));
    const first = readId;
    readId = "";
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) controller.enqueue({ type: "tool-call", toolCallId: first, toolName: "readProjectFile",
        input: JSON.stringify({ path: name, grantId: grant.id, ...(format === "svg" ? { svgView: "image" } : {}) }) });
      else {
        controller.enqueue({ type: "text-start", id: "local-image" });
        controller.enqueue({ type: "text-delta", id: "local-image", delta: "Finished." });
        controller.enqueue({ type: "text-end", id: "local-image" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const ask = async (id: string, text: string) => {
    const response = await route.POST(request({ chatId: chat.id, messages: [ui(id, text)] }));
    assert.equal(response.status, 200, await response.clone().text());
    await wireText(response);
  };
  await ask("inspect-local", `Inspect ${name} as an image`);
  const step = await db.agentStep.findFirstOrThrow({ where: { run: { chatId: chat.id }, toolName: "readProjectFile", state: "done" } });
  const { imageId } = step.output as { imageId: string };
  assert.equal(imageId, `local-${step.id}`);
  const original = format === "png" ? source : (await loadRecordedImage(chat.id, imageId)).bytes;
  assert.ok(calls.at(-1)?.includes(original.toString("base64")), calls.at(-1)?.slice(-2200));
  if (format === "svg") {
    assert.equal((await sharp(original).metadata()).format, "png");
    const pixels = await sharp(original).ensureAlpha().raw().toBuffer();
    const row = Buffer.from("113355ff113355ffdd5522ffdd5522ff", "hex");
    assert.deepEqual(pixels, Buffer.concat([row, row, row, row]));
    assert.ok(!calls.at(-1)?.includes(source.toString("base64")));
  }
  for (const [index, prompt] of [`请不要再读取${name}`, "不要看上一张图", "这段代码的意图是什么？", "Describe the previous image.", `Menciona «${name}» sin abrirlo.`].entries()) {
    await ask("mention-" + index, prompt);
    assert.match(calls.at(-1)!, /Earlier local images/);
    assert.ok(calls.at(-1)!.includes(imageId));
    assert.ok(!calls.at(-1)!.includes(original.toString("base64")));
  }
  assert.equal(await db.agentStep.count({ where: { run: { chatId: chat.id }, toolName: "readProjectFile" } }), 1);
  if (format === "png") {
    const other = await diagram("#713674");
    writeFileSync(join(root, "selected.png"), other);
    writeFileSync(join(root, "notes.txt"), "USER-SELECTED-NOTES");
    const text = 'Inspect @"selected.png" and @"notes.txt". Do not open diagram.png.';
    await ask("unbound", text);
    assert.doesNotMatch(calls.at(-1)!, /USER-SELECTED-NOTES/);
    assert.ok(!calls.at(-1)!.includes(other.toString("base64")));
    const { updatedAt } = await db.directoryGrant.findUniqueOrThrow({ where: { id: grant.id } });
    const workspaceReferences = ["selected.png", "notes.txt"].map(path => ({
      path, kind: "file", grantId: grant.id, revision: updatedAt.toISOString(),
    }));
    const selected = await route.POST(request({ chatId: chat.id, messages: [{ ...ui("selected", text), metadata: { workspaceReferences } }] }));
    assert.equal(selected.status, 200);
    await wireText(selected);
    assert.match(calls.at(-1)!, /USER-SELECTED-NOTES/);
    assert.ok(calls.at(-1)!.includes(other.toString("base64")));
    assert.ok(!calls.at(-1)!.includes(original.toString("base64")));
  }
  readId = "view-again";
  await ask("follow-local", `How many shapes does ${name} show?`);
  assert.ok(!calls.at(-2)!.includes(original.toString("base64")));
  assert.ok(calls.at(-1)?.includes(original.toString("base64")), calls.at(-1)?.slice(-2200));
  const boundary = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  const { historyRevision } = await db.chat.findUniqueOrThrow({ where: { id: chat.id }, select: { historyRevision: true } });
  await db.chat.update({ where: { id: chat.id }, data: {
    summary: `[Task state v1]\nThe user inspected ${name}.`, summaryRevision: historyRevision, summaryUpToMessageId: boundary.id,
  } });
  readId = "view-after-summary";
  await ask("follow-after-summary", `What colors are in ${name}?`);
  assert.match(calls.at(-2)!, /Earlier local images.*readProjectFile/);
  assert.ok(!calls.at(-2)!.includes(original.toString("base64")));
  assert.doesNotMatch(calls.at(-1)!, /inspect-diagram/);
  assert.ok(calls.at(-1)?.includes(original.toString("base64")));
  await assert.rejects(loadRecordedImage("different-conversation", imageId), { code: "NOT_FOUND" });
  const edit = { operation: "edit" as const, prompt: "Change the background", localImageReferences: [imageId] };
  await assert.rejects(runGenerateImage(edit, { chatId: chat.id, request: "Make a new image" }), { code: "VALIDATION_ERROR" });
  assert.equal(providerState.imageCalls.length, 0);
  await runGenerateImage(edit, { chatId: chat.id, request: `Change the background in ${name}` });
  assert.deepEqual(providerState.imageCalls[0].files.map(file => Buffer.from(file.data)), [original]);
  const replacement = await diagram("#aabbcc");
  writeFileSync(path, replacement);
  await ask("stale-local", `Check ${name} again`);
  assert.ok(!calls.at(-1)?.includes(replacement.toString("base64")));
  assert.ok(!calls.at(-1)?.includes(original.toString("base64")));
  await assert.rejects(loadRecordedImage(chat.id, imageId), { code: "NOT_FOUND" });
  await assert.rejects(runGenerateImage(edit, { chatId: chat.id, request: `Change ${name} again` }), { code: "VALIDATION_ERROR" });
  assert.equal(providerState.imageCalls.length, 1);
});

test("a selected PDF page reaches the model as pixels and is reread only from its current file and page", async t => {
  const { loadRecordedImage, localImageReferences } = await import("@/lib/project-files/image-reference");
  const { localImageReceiptSchema } = await import("@/lib/project-files/image-receipt");
  const { createLocalFileImages } = await import("@/lib/project-files/content");
  const { readProjectFileForChat } = await import("@/lib/project-files/service");
  const { renderPdfPageImage } = await import("@/lib/documents/pdf-page-image");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const file = join(root, "manual.pdf");
  const pdf = await scannedPdf([{ text: "Original text layer" }, ["Scan of the checklist", "Page two"]]);
  writeFileSync(file, pdf);
  const grant = await createGrant({ path: root });
  const chat = await db.chat.create({ data: { title: "PDF page", workspaceGrantId: grant.id, approvalRule: "full" } });
  const imageArgs = { grantId: grant.id, path: "manual.pdf", pdfView: "image" as const, startPage: 2 };
  const text = await readProjectFileForChat({ grantId: grant.id, path: "manual.pdf", startLine: 1, lineCount: 200 });
  assert.ok("excerpts" in text && text.excerpts[0].text.includes("Original text layer"));
  const images = createLocalFileImages(() => true);
  await assert.rejects(readProjectFileForChat({ ...imageArgs, startPage: 3, startLine: 1, lineCount: 200 }, images), { code: "VALIDATION_ERROR" });
  await assert.rejects(readProjectFileForChat({ ...imageArgs, startLine: 1, lineCount: 200 }, createLocalFileImages(() => false)), { code: "VALIDATION_ERROR" });
  const cancelled = AbortSignal.abort();
  await assert.rejects(readProjectFileForChat({ ...imageArgs, startLine: 1, lineCount: 200 }, images, undefined, cancelled), { name: "AbortError" });
  const controller = new AbortController();
  const rendering = renderPdfPageImage(pdf, 2, controller.signal);
  controller.abort();
  await assert.rejects(rendering, { name: "AbortError" });

  const sent: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    sent.push(JSON.stringify(options.prompt, function(key, value: unknown) {
      const original = this[key] as unknown;
      return original instanceof Uint8Array ? Buffer.from(original).toString("base64") : value;
    }));
    const first = sent.length === 1 || sent.length === 3;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) controller.enqueue({ type: "tool-call", toolCallId: "inspect-pdf-page-" + sent.length, toolName: "readProjectFile",
        input: JSON.stringify({ ...imageArgs, startPage: sent.length === 1 ? 2 : 1 }) });
      else {
        controller.enqueue({ type: "text-start", id: "pdf-page" });
        controller.enqueue({ type: "text-delta", id: "pdf-page", delta: "Page inspected." });
        controller.enqueue({ type: "text-end", id: "pdf-page" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId: chat.id, messages: [ui("pdf-page-user", "Inspect page 2 of manual.pdf as an image")] }));
  assert.equal(response.status, 200);
  assert.match(await wireText(response), /Page inspected/);
  const step = await db.agentStep.findFirstOrThrow({ where: { run: { chatId: chat.id }, toolName: "readProjectFile", state: "done" } });
  const receipt = localImageReceiptSchema.parse(step.output);
  assert.equal(receipt.format, "pdf");
  assert.equal(receipt.pageNumber, 2);
  assert.equal(receipt.totalPages, 2);
  const image = await loadRecordedImage(chat.id, receipt.imageId);
  assert.ok(sent.at(-1)?.includes(image.bytes.toString("base64")), "the source page's bytes reached the model");
  assert.match(sent.at(-1)!, /"pageNumber\\?":2/);
  assert.equal((await sharp(image.bytes).metadata()).height, 300, "page 2 has the scanned page's dimensions");
  const firstPage = await route.POST(request({ chatId: chat.id, messages: [ui("other-page", "Now inspect page 1 of manual.pdf")] }));
  assert.match(await wireText(firstPage), /Page inspected/);
  assert.ok(!sent[2].includes(image.bytes.toString("base64")), "the previous page was only a reference");
  const access = { workspaceId: grant.id, workspace: true, external: false };
  const pages = await localImageReferences(chat.id, access);
  assert.deepEqual(pages.map(page => [page.pdfView, page.startPage]), [["image", 1], ["image", 2]]);
  assert.equal(pages[0].sourceVersion, pages[1].sourceVersion);
  assert.equal(pages[1].imageId, receipt.imageId);
  assert.deepEqual(await localImageReferences(chat.id, { ...access, workspace: false, external: true }), []);
  assert.deepEqual(await localImageReferences(chat.id, { ...access, workspaceId: null }), []);
  assert.deepEqual(await localImageReferences(chat.id, access, { through: { createdAt: step.startedAt } }), []);
  const reply = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant", content: { contains: pages[0].imageId } } });
  await db.message.delete({ where: { id: reply.id } });
  assert.ok(await db.agentStep.findUnique({ where: { id: pages[0].imageId.slice(6) } }), "deleting a reply retains the execution record");
  assert.deepEqual(await localImageReferences(chat.id, access), [pages[1]], "only receipts in surviving replies belong to the history");
  await assert.rejects(loadRecordedImage(chat.id, pages[0].imageId), { code: "NOT_FOUND" }, "an old ID cannot reopen a removed reply");
  const { checkImageEdit } = await import("@/tools/definitions/image-edit-binding");
  const stale = { operation: "edit" as const, prompt: "Crop the figure", localImageReferences: [pages[0].imageId] };
  assert.match(await checkImageEdit(stale, chat.id, undefined, "Crop manual.pdf") ?? "", /no longer be read/);
  await db.agentStep.createMany({ data: Array.from({ length: 64 }, (_, index) => ({
    runId: step.runId, position: index + 100, toolName: "readProjectFile", state: "done", kind: "tool",
    output: { path: "notes.txt", lines: [{ line: 1, text: "Unrelated text" }] },
  })) });
  assert.deepEqual(await localImageReferences(chat.id, access), [pages[1]], "text reads do not push images out of the picture history");
  await assert.rejects(loadRecordedImage("different-conversation", receipt.imageId), { code: "NOT_FOUND" });
  writeFileSync(file, await scannedPdf([{ text: "A replacement document" }]));
  await assert.rejects(loadRecordedImage(chat.id, receipt.imageId), { code: "NOT_FOUND" });
  await revokeGrant(grant.id);
  assert.deepEqual(await localImageReferences(chat.id, access), []);
});

function fileReply(calls: { toolName: string; toolCallId: string; input: object }[]) {
  return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    for (const call of calls) controller.enqueue({ type: "tool-call", ...call, input: JSON.stringify(call.input) });
    if (!calls.length) {
      controller.enqueue({ type: "text-start", id: "answer" });
      controller.enqueue({ type: "text-delta", id: "answer", delta: "Checked the file." });
      controller.enqueue({ type: "text-end", id: "answer" });
    }
    controller.enqueue({ type: "finish", finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: undefined }, usage });
    controller.close();
  } }) };
}

for (const [path, canonical, reason] of [
  ["queue.json", "queue.json", "version-changed"],
  ["./queue.json", "queue.json", "version-changed"],
  [".\\queue.json", "queue.json", "version-changed"],
  [".\\jobs\\queue.json", "jobs/queue.json", "version-changed"],
  ["./jobs/../queue.json", "queue.json", "traversal"],
  ["jobs/./queue.json", "jobs/queue.json", "traversal"],
  ["./.env", "queue.json", "sensitive"],
  ["./missing.json", "queue.json", "not-found"],
] as const) test("a chat read explains " + reason + " for " + path + " and recovers the current version", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  mkdirSync(join(root, "jobs"));
  const file = join(root, canonical);
  const initial = '{"pending":1}', current = '{"pending":2}';
  writeFileSync(file, initial);
  const grant = await createGrant({ path: root });
  const { id: chatId } = await db.chat.create({ data: { title: "Read queue", workspaceGrantId: grant.id, approvalRule: "full" } });
  const prompts: LanguageModelV3Prompt[] = [];
  const receipt = (index: number) => {
    const part = prompts[index].flatMap(message => message.role === "tool" ? message.content : [])
      .find(part => part.type === "tool-result" && part.toolCallId === "read-" + index);
    assert.ok(part?.type === "tool-result" && part.toolName === "readProjectFile");
    return part.output;
  };
  const conflict = reason === "version-changed";
  const code = { "version-changed": "CONFLICT", traversal: "VALIDATION_ERROR", sensitive: "FORBIDDEN", "not-found": "NOT_FOUND" }[reason];
  t.mock.method(languageModel, "doStream", async options => {
    const index = prompts.push(options.prompt);
    let input: { grantId: string; path: string; expectedHash?: string } | undefined;
    if (index === 1) input = { grantId: grant.id, path: canonical };
    if (index === 2) {
      const read = receipt(1);
      assert.equal(read.type, "json");
      writeFileSync(file, current);
      input = { grantId: grant.id, path, expectedHash: (read.value as { hash: string }).hash };
    }
    if (index === 3) input = { grantId: grant.id, path: conflict ? path : canonical };
    return fileReply(input ? [{ toolCallId: "read-" + index, toolName: "readProjectFile", input }] : []);
  });
  const response = await route.POST(request({ chatId, messages: [ui("queue-user", "Check queue.json again if it changed.")] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  assert.match(wire, /Checked the file/);
  assert.equal(prompts.length, 4);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(row.content)!;
  const steps = await db.agentStep.findMany({ where: { run: { chatId }, toolName: "readProjectFile" }, orderBy: { position: "asc" } });
  assert.deepEqual(steps.map(step => [step.toolCallId, step.state]), [["read-1", "done"], ["read-2", "failed"], ["read-3", "done"]]);
  assert.deepEqual(saved.tools.map(tool => [tool.toolCallId, tool.state]),
    [["read-1", "output-available"], ["read-2", "output-error"], ["read-3", "output-available"]]);
  assert.equal((saved.tools[1].input as { expectedHash: string }).expectedHash, contentHash(Buffer.from(initial)));
  const error = JSON.parse(saved.tools[1].errorText!).error;
  assert.ok(wire.includes(JSON.stringify(saved.tools[1].errorText)), "the chat stream delivers the saved failure");
  const failed = receipt(2);
  assert.equal(steps[1].errorCode, code);
  assert.equal(error.code, code);
  assert.equal(error.details.reason, reason);
  assert.equal(failed.type, "error-text");
  assert.equal(failed.value, error.message);
  if (conflict) {
    assert.equal(error.details.path, canonical);
    assert.equal(error.details.readTool, "readProjectFile");
    assert.match(error.message, /queue\.json.*变化/);
    assert.match(error.message, /readProjectFile/);
    assert.match(error.message, /(?:省略|不传|去掉).*expectedHash/);
    assert.match(error.messageEn, /readProjectFile.*omit.*expectedHash/);
    assert.match(error.message, /重读|重新读取/);
    assert.doesNotMatch(error.message, /生成新的编辑/);
    assert.ok(error.message.includes(contentHash(Buffer.from(current))));
  } else if (reason === "traversal") {
    assert.match(error.message, /相对路径/);
    assert.match(error.message, /\.\..*中间的 \./);
  } else {
    assert.match(error.message, reason === "sensitive" ? /受保护|凭据/ : /找不到/);
  }
  for (const [index, text] of [[1, initial], [3, current]] as const) {
    const read = receipt(index);
    assert.equal(read.type, "json");
    const hash = contentHash(Buffer.from(text));
    const output = read.value as { grantId: string; path: string; hash: string; lines: unknown[] };
    assert.deepEqual([output.grantId, output.path, output.hash, output.lines], [grant.id, canonical, hash, [{ line: 1, text }]]);
    assert.deepEqual(saved.tools[index - 1].output, output);
    const recorded = steps[index - 1].output as { grantId: string; path: string; hash: string };
    assert.deepEqual([recorded.grantId, recorded.path, recorded.hash], [grant.id, canonical, hash]);
  }
  assert.equal(readFileSync(file, "utf8"), current);
});

async function reviewFiles() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const file = join(root, "notes.txt");
  writeFileSync(file, "before\n");
  const { id: grantId } = await createGrant({ path: root });
  const { id: chatId } = await db.chat.create({ data: { title: "Review files", workspaceGrantId: grantId, approvalRule: "ask" } });
  const user = ui("files-user", "Review and organize notes.txt.");
  const send = (reply?: unknown) => route.POST(request({ chatId, storedHistory: true, messages: reply ? [user, reply] : [user] }));
  const saved = () => db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const steps = () => db.agentStep.count({ where: { run: { chatId } } });
  return { root, file, grantId, send, saved, steps };
}

test("invalid workspace write targets explain the refusal before approval or execution", async t => {
  const { root, file, grantId, send, saved, steps } = await reviewFiles();
  const valid = { path: "./notes.txt", content: "changed\n", expectedHash: contentHash(readFileSync(file)) };
  const calls = [
    { toolCallId: "single", toolName: "editProjectFile", input: { grantId, path: "./.env", content: "changed" } },
    { toolCallId: "batch", toolName: "editProjectFiles", input: { grantId, changes: [valid, { path: ".\\jobs\\..\\other.txt", content: "other" }] } },
    { toolCallId: "copy", toolName: "organizeProjectFile", input: { grantId, operation: "copy", path: valid.path, destination: "./.git/config" } },
  ];
  const prompts: LanguageModelV3Prompt[] = [];
  t.mock.method(languageModel, "doStream", async options => fileReply(prompts.push(options.prompt) === 1 ? calls : []));
  const wire = await wireText(await send());
  assert.match(wire, /Checked the file/);
  assert.doesNotMatch(wire, /tool-approval-request|INTERNAL_ERROR/);
  assert.equal(prompts.length, 2);
  const results = prompts[1].flatMap(message => message.role === "tool" ? message.content : []);
  const tools = decodePersistedAssistantToolMessage((await saved()).content)!.tools;
  assert.deepEqual(tools.map(tool => [tool.toolCallId, tool.state]), calls.map(call => [call.toolCallId, "output-error"]));
  for (const tool of tools) {
    const failure = JSON.parse(tool.errorText!).error;
    const traversal = tool.toolCallId === "batch";
    assert.equal(failure.code, traversal ? "VALIDATION_ERROR" : "FORBIDDEN");
    assert.equal(failure.details.reason, traversal ? "traversal" : "sensitive");
    assert.ok(!failure.message.includes(root) && wire.includes(JSON.stringify(tool.errorText)));
    const result = results.find(part => part.type === "tool-result" && part.toolCallId === tool.toolCallId);
    assert.ok(result?.type === "tool-result" && result.output.type === "error-text");
    assert.ok(result.output.value.includes(failure.message));
  }
  assert.equal(await steps(), 0);
  assert.deepEqual(readdirSync(root), ["notes.txt"]);
  assert.equal(readFileSync(file, "utf8"), "before\n");
});

test("a missing workspace source retains the copy approval without executing or asking the model again", async t => {
  const { root, file, grantId, send, saved, steps } = await reviewFiles();
  const copy = { toolCallId: "copy", toolName: "organizeProjectFile",
    input: { grantId, operation: "copy", path: "./notes.txt", destination: ".\\copy.txt" } };
  const model = t.mock.method(languageModel, "doStream", async () => fileReply([copy]));
  assert.match(await wireText(await send()), /tool-approval-request/);
  const row = await saved();
  const [tool] = decodePersistedAssistantToolMessage(row.content)!.tools;
  assert.equal(tool.state, "approval-requested");
  assert.partialDeepStrictEqual(tool.input, { binding: { path: "notes.txt", destination: "copy.txt" } });
  renameSync(file, join(root, "moved.txt"));
  const refused = await send({ role: "assistant", id: row.clientMessageId ?? row.id, parts: [{
    type: "tool-organizeProjectFile", toolCallId: tool.toolCallId, input: tool.input,
    state: "approval-responded", approval: { id: tool.approval!.id, approved: true },
  }] });
  assert.equal(refused.status, 404);
  assert.partialDeepStrictEqual((await refused.json()).error, { code: "NOT_FOUND", details: { reason: "not-found", approvalRetained: true } });
  assert.equal((await saved()).content, row.content);
  assert.equal(model.mock.calls.length, 1);
  assert.equal(await steps(), 0);
  assert.deepEqual(readdirSync(root), ["moved.txt"]);
  assert.equal(readFileSync(join(root, "moved.txt"), "utf8"), "before\n");
});

test("a model reads, fails an inexact edit, sees why, corrects it and the file changes once", { timeout: 30_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  writeFileSync(join(root, "math.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
  const grant = await createGrant({ path: root });
  const hash = contentHash(readFileSync(join(root, "math.ts")));
  const prompts: string[] = [];
  const steps = [
    { name: "readProjectFile", input: { grantId: grant.id, path: "math.ts" } },
    { name: "editProjectFile", input: { grantId: grant.id, path: "math.ts", expectedHash: hash, edits: [{ oldText: "return a - b;\n", newText: "return a + b;\n" }, { oldText: "    return a - b;", newText: "x" }] } },
    { name: "editProjectFile", input: { grantId: grant.id, path: "math.ts", expectedHash: hash, edits: [{ oldText: "  return a - b;", newText: "  return a + b;" }] } },
  ];
  let call = 0;
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    const step = steps[call++];
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step) controller.enqueue({ type: "tool-call", toolCallId: `call-${call}`, toolName: step.name, input: JSON.stringify(step.input) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "Fixed add()." }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: step ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId: (await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grant.id, approvalRule: "full" } })).id, messages: [ui("edit-user", "Fix add() in math.ts")] }));
  assert.equal(response.status, 200);
  assert.match(await wireText(response), /Fixed add\(\)/);
  assert.equal(readFileSync(join(root, "math.ts"), "utf8"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  assert.match(prompts[1], /"line":2,"text":"  return a - b;"/, "the read result reaches the model");
  assert.match(prompts[2], /找不到 edits\[1\]\.oldText/, "the failed edit explains itself to the model");
  assert.match(prompts[2], /math\.ts：.*重读.*1–3.*readProjectFile/);
  const rows = await db.message.findMany({ where: { role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(rows[0].content)!;
  const edits = saved.tools.filter(tool => tool.toolName === "editProjectFile");
  assert.deepEqual(edits.map(tool => tool.state), ["output-error", "output-available"]);
  assert.deepEqual(JSON.parse(edits[0].errorText!).error.details, {
    reason: "text-not-found", path: "math.ts", readTool: "readProjectFile", ranges: [{ startLine: 1, lineCount: 3 }],
  });
  const summary = collectEditedFiles(saved.tools.map(tool => ({ type: `tool-${tool.toolName}`, state: tool.state, output: tool.output })));
  assert.deepEqual(summary.files.map(file => [file.path, file.kind]), [["math.ts", "modified"]]);
});

for (const [outcome, title] of [
  ["committed", "a read and a terminal check in the same model step both observe the committed edit"],
  ["conflict", "a conflicting edit prevents the same model step from reading or testing the uncommitted change"],
  ["mixed", "a command cannot obtain a resumable approval while its automatic prerequisite is failing"],
  ["invalid", "a rejected edit input prevents a same-step command from verifying unchanged files"],
  ["pending", "a read following an edit in the same model step is skipped while the edit awaits approval"],
] as const) test(title, { timeout: 30_000 }, async t => {
  const { getToolDescriptor } = await import("@/tools/catalog");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const path = "state.txt", file = join(root, path);
  writeFileSync(file, "pending");
  const grant = await createGrant({ path: root });
  const approvalRule = outcome === "pending" ? "ask" : outcome === "mixed" ? "acceptEdits" : "full";
  const { id: chatId } = await db.chat.create({ data: { title: "Verify change", workspaceGrantId: grant.id, approvalRule } });
  const target = { grantId: grant.id, path };
  const command = process.platform === "win32" ? "Get-Content -LiteralPath 'state.txt'" : "cat state.txt";
  const calls = [
    { toolCallId: "publish", toolName: "editProjectFile", input: { ...target, expectedHash: contentHash(readFileSync(file)), edits: [{ oldText: outcome === "invalid" ? "missing" : "pending", newText: "published" }] } },
    { toolCallId: "inspect", toolName: "readProjectFile", input: target },
    { toolCallId: "verify", toolName: "runTerminalCommand", input: { grantId: grant.id, command } },
  ];
  // Pause after the edit has been bound to the original bytes, before it can publish them.
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  for (const { toolName } of calls) {
    const descriptor = getToolDescriptor(toolName)!;
    const execute = descriptor.execute;
    t.mock.method(descriptor, "execute", async context => {
      events.push(`start:${context.toolCallId}`);
      if (toolName === "editProjectFile") { started(); await gate; }
      const result = await execute(context);
      events.push(`done:${context.toolCallId}`);
      return result;
    });
  }
  const prompts: LanguageModelV3Prompt[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(options.prompt);
    const first = prompts.length === 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) {
        for (const call of calls) controller.enqueue({ type: "tool-call", ...call, input: JSON.stringify(call.input) });
      } else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Results received." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId, messages: [ui("publish-user", "Publish state.txt, then read it and check it in the terminal.")] }));
  assert.equal(response.status, 200);
  if (outcome === "conflict" || outcome === "mixed" || outcome === "committed") {
    // Keep the edit blocked until the server has received all three calls.
    const reader = response.clone().body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let stream = "";
      while (!stream.includes('"toolCallId":"verify"')) {
        const item = await reader.read();
        assert.ok(!item.done, "the terminal call never arrived");
        stream += item.value;
      }
      await entered;
      if (outcome !== "committed") writeFileSync(file, "external");
    } finally { release(); void reader.cancel(); }
  } else release();
  const wire = await wireText(response);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(row.content)!;
  const identities = calls.map(call => [call.toolCallId, call.toolName]);
  assert.deepEqual(saved.steps?.[0].calls, calls.map(call => call.toolCallId));
  assert.deepEqual(saved.tools.map(tool => [tool.toolCallId, tool.toolName]), identities);
  if (outcome === "pending") {
    assert.equal(prompts.length, 1);
    assert.deepEqual(events, []);
    assert.equal(saved.tools[0].state, "approval-requested");
    assert.equal((saved.tools[1].output as { skipped: string }).skipped, "dependency-unmet");
    assert.equal((saved.tools[2].output as { skipped: string }).skipped, "dependency-unmet");
    assert.equal(readFileSync(file, "utf8"), "pending");
    return;
  }
  assert.match(wire, /Results received/);
  assert.equal(prompts.length, 2);
  const results = prompts[1].flatMap(message => message.role === "tool" ? message.content : []).filter(part => part.type === "tool-result");
  assert.deepEqual(results.map(result => [result.toolCallId, result.toolName]), identities);
  if (outcome === "conflict" || outcome === "mixed" || outcome === "invalid") {
    assert.equal(readFileSync(file, "utf8"), outcome === "invalid" ? "pending" : "external");
    assert.deepEqual(events, outcome === "invalid" ? [] : ["start:publish"]);
    assert.equal(saved.tools[0].state, "output-error");
    for (const index of [1, 2]) {
      assert.equal((saved.tools[index].output as { skipped: string }).skipped, "dependency-unmet");
      assert.match(JSON.stringify(results[index].output), /dependency-unmet/);
    }
  } else {
    assert.equal(readFileSync(file, "utf8"), "published");
    assert.deepEqual(events, ["start:publish", "done:publish", "start:inspect", "done:inspect", "start:verify", "done:verify"]);
    const hash = contentHash(readFileSync(file));
    assert.equal((saved.tools[0].output as { hash: string }).hash, hash);
    assert.deepEqual((saved.tools[1].output as { lines: unknown[] }).lines, [{ line: 1, text: "published" }]);
    const terminal = saved.tools[2].output as { exitCode: number; stdout: string };
    assert.equal(terminal.exitCode, 0);
    assert.equal(terminal.stdout.trim(), "published");
    const [edit, read, check] = results.map(({ output }) => {
      assert.equal(output.type, "json");
      return output.value as Record<string, unknown>;
    });
    assert.equal(edit.hash, hash);
    assert.deepEqual(read.lines, [{ line: 1, text: "published" }]);
    assert.equal(check.stdout, terminal.stdout);
  }
});

test("under the ask rule the edit waits with its diff and nothing is written until approved", { timeout: 30_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  writeFileSync(join(root, "README.md"), "# Old title\n");
  const grant = await createGrant({ path: root });
  const hash = contentHash(readFileSync(join(root, "README.md")));
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    controller.enqueue({ type: "tool-call", toolCallId: "edit-1", toolName: "editProjectFile", input: JSON.stringify({ grantId: grant.id, path: "README.md", expectedHash: hash, edits: [{ oldText: "Old title", newText: "New title" }] }) });
    controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage });
    controller.close();
  } }) }));
  const response = await route.POST(request({ chatId: (await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grant.id } })).id, messages: [ui("approval-user", "Rename the title")] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  assert.match(wire, /approval-requested|tool-approval-request/);
  assert.match(wire, /-# Old title\\n\+# New title/, "the approval carries the server-computed diff");
  assert.equal(readFileSync(join(root, "README.md"), "utf8"), "# Old title\n");
});

test("a stale edit retains the entire approval batch until the user declines it", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const paths = ["first.txt", "second.txt"];
  for (const path of paths) writeFileSync(join(root, path), "before\n");
  const grant = await createGrant({ path: root });
  const { id: chatId } = await db.chat.create({ data: { title: "Review edits", workspaceGrantId: grant.id } });
  const contents = () => paths.map(path => readFileSync(join(root, path), "utf8"));
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const propose = ++calls === 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (propose) for (const [index, path] of paths.entries()) {
        controller.enqueue({ type: "tool-call", toolCallId: `edit-${index}`, toolName: "editProjectFile",
          input: JSON.stringify({ grantId: grant.id, path, expectedHash: contentHash(Buffer.from("before\n")), content: "after\n" }) });
      } else {
        controller.enqueue({ type: "text-start", id: "result" });
        controller.enqueue({ type: "text-delta", id: "result", delta: "Only the first edit was approved." });
        controller.enqueue({ type: "text-end", id: "result" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: propose ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const user = ui("review", "Edit both files.");
  const send = (reply?: unknown) => route.POST(request({ chatId, storedHistory: true, messages: reply ? [user, reply] : [user] }));
  await wireText(await send());
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = () => db.message.findUniqueOrThrow({ where: { id: row.id } });
  const tools = decodePersistedAssistantToolMessage(row.content)!.tools;
  assert.deepEqual(tools.map(tool => tool.state), ["approval-requested", "approval-requested"]);
  const respond = (both: boolean) => send({
    role: "assistant", id: row.clientMessageId ?? row.id,
    parts: tools.map((tool, index) => ({ type: "tool-editProjectFile", toolCallId: tool.toolCallId,
      input: tool.input, state: "approval-responded", approval: { id: tool.approval!.id, approved: both || index === 0 } })),
  });
  writeFileSync(join(root, paths[1]), "someone else's edit\n");
  const refused = await respond(true);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.details.approvalRetained, true);
  assert.equal((await saved()).content, row.content);
  assert.deepEqual(contents(), ["before\n", "someone else's edit\n"]);
  assert.equal(calls, 1);
  assert.match(await wireText(await respond(false)), /Only the first edit was approved/);
  assert.deepEqual(contents(), ["after\n", "someone else's edit\n"]);
  assert.deepEqual(decodePersistedAssistantToolMessage((await saved()).content)!.tools.map(tool => tool.state),
    ["output-available", "output-denied"]);
  assert.equal((await respond(false)).status, 409);
  assert.equal(calls, 2);
  assert.deepEqual(contents(), ["after\n", "someone else's edit\n"]);
});

test("pending reads saved under the previous approval policy can resume across workspace switches", async t => {
  const folder = () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-")));
    roots.push(root);
    return root;
  };
  const a = await createGrant({ path: folder() }), b = await createGrant({ path: folder() });
  const path = join(folder(), "meeting.txt");
  writeFileSync(path, "original");
  const chat = await db.chat.create({ data: { title: "Meeting", workspaceGrantId: a.id } });
  const userText = "Update meeting.txt. Preserve this quote:\n\nConversation workspace: original quote";
  const message = ui("external-switch", userText);
  const userPrompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    userPrompts.push(JSON.stringify(options.prompt.filter((part: { role: string }) => part.role === "user")));
    const index = userPrompts.length;
    const read = index === 2 ? await db.agentStep.findFirstOrThrow({ where: { run: { chatId: chat.id }, toolCallId: "read-meeting", state: "done" } }) : null;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      const fields = { path, reason: "Update meeting" };
      if (index === 1) controller.enqueue({ type: "tool-call", toolName: "readExternalProjectFile",
        toolCallId: "read-meeting", input: JSON.stringify(fields) });
      else if (read) controller.enqueue({ type: "tool-call", toolName: "editExternalProjectFile", toolCallId: "edit-meeting",
        input: JSON.stringify({ ...fields, content: "updated", expectedHash: contentHash(Buffer.from("original")),
          readRunId: read.runId, readCallId: read.toolCallId }) });
      else {
        controller.enqueue({ type: "text-start", id: "done" });
        controller.enqueue({ type: "text-delta", id: "done", delta: "Updated" });
        controller.enqueue({ type: "text-end", id: "done" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: index <= 2 ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  // Generate a pending read with the former descriptor, then resume it with today's tools.
  const { readExternalProjectFileTool } = await import("@/tools/external-project-files");
  assert.equal(readExternalProjectFileTool.requiresApproval, undefined);
  readExternalProjectFileTool.requiresApproval = true;
  try {
    await wireText(await route.POST(request({ chatId: chat.id, messages: [message] })));
  } finally {
    delete readExternalProjectFileTool.requiresApproval;
  }
  assert.ok(userPrompts[0].includes(a.id));
  const originalContext = async () => (await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "user" } })).requestContext;
  const saved = await originalContext();
  assert.ok(saved?.includes(a.id));
  for (const [toolCallId, workspaceGrantId] of [["read-meeting", b.id], ["edit-meeting", null]] as const) {
    const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
    const tool = decodePersistedAssistantToolMessage(row.content)!.tools.find(tool => tool.toolCallId === toolCallId)!;
    assert.ok(tool, toolCallId);
    assert.equal(tool.state, "approval-requested");
    await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId } });
    const response = await route.POST(request({ chatId: chat.id, messages: [message, {
      role: "assistant", id: row.clientMessageId ?? row.id, parts: [{ type: "tool-" + tool.toolName, toolCallId,
        state: "approval-responded", input: tool.input, approval: { id: tool.approval!.id, approved: true } }],
    }] }));
    assert.equal(response.status, 200, await response.clone().text());
    await wireText(response);
    const prompt = userPrompts.at(-1)!;
    assert.ok(prompt.includes(JSON.stringify(userText)));
    assert.ok(!prompt.includes(a.id), "the original workspace should no longer be current");
    assert.equal(await originalContext(), saved);
    assert.equal(prompt.includes(b.id), !!workspaceGrantId);
    assert.equal(prompt.includes("Conversation workspace: none selected"), !workspaceGrantId);
  }
  assert.equal(readFileSync(path, "utf8"), "updated");
});

test("successive approvals submitted alone preserve earlier reads and writes in the same reply", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  for (const name of ["one.txt", "two.txt"]) writeFileSync(join(root, name), "before\n");
  const grant = await createGrant({ path: root });
  const chat = await db.chat.create({ data: { title: "Continue approved edits", workspaceGrantId: grant.id, approvalRule: "ask" } });
  const edits = [{ id: "edit-one", path: "one.txt" }, { id: "edit-two", path: "two.txt" }];
  const plan = [
    { name: "readProjectFile", id: "initial-read", input: { grantId: grant.id, path: "one.txt" } },
    ...edits.map(({ id, path }) => ({ name: "editProjectFile", id,
      input: { grantId: grant.id, path, expectedHash: contentHash(Buffer.from("before\n")), content: "after\n" } })),
  ];
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    const next = plan[prompts.length];
    prompts.push(JSON.stringify(options.prompt));
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (next) controller.enqueue({ type: "tool-call", toolName: next.name, toolCallId: next.id, input: JSON.stringify(next.input) });
      else {
        controller.enqueue({ type: "text-start", id: "finished" });
        controller.enqueue({ type: "text-delta", id: "finished", delta: "Both files changed." });
        controller.enqueue({ type: "text-end", id: "finished" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: next ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const message = ui("approval-history", "Update both files after reading the first one");
  await wireText(await route.POST(request({ chatId: chat.id, messages: [message] })));
  const saved = () => db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  for (const { id, path } of edits) {
    const row = await saved();
    const tool = decodePersistedAssistantToolMessage(row.content)!.tools.find(tool => tool.toolCallId === id)!;
    assert.equal(tool.state, "approval-requested");
    const part = { type: "tool-editProjectFile", toolCallId: id, state: "approval-responded", input: tool.input, approval: { id: tool.approval!.id, approved: true } };
    const submit = (parts: (typeof part)[]) => route.POST(request({ chatId: chat.id, messages: [
      message, { role: "assistant", id: row.clientMessageId ?? row.id, parts },
    ] }));
    if (id === "edit-one") {
      const duplicate = await submit([part, part]);
      assert.ok([400, 409].includes(duplicate.status));
      assert.equal(readFileSync(join(root, path), "utf8"), "before\n");
    }
    const response = await submit([part]);
    assert.equal(response.status, 200, await response.clone().text());
    await wireText(response);
    assert.equal(readFileSync(join(root, path), "utf8"), "after\n");
  }
  const answer = decodePersistedAssistantToolMessage((await saved()).content)!;
  assert.equal(answer.text, "Both files changed.");
  assert.deepEqual(answer.tools.map(tool => [tool.toolCallId, tool.state]), [
    ["initial-read", "output-available"], ["edit-one", "output-available"], ["edit-two", "output-available"],
  ]);
  const seen = JSON.parse(prompts.at(-1)!) as { role: string; content: { type: string; toolCallId?: string }[] }[];
  assert.deepEqual(seen.filter(message => message.role === "tool").flatMap(message => message.content.map(part => part.toolCallId)),
    ["initial-read", "edit-one", "edit-two"]);
});

test("a template allowing the terminal describes its file tools truthfully and an edit it proposed can be approved", { timeout: 30_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  writeFileSync(join(root, "README.md"), "# Old title\n");
  const grant = await createGrant({ path: root });
  const template = await saveAssistant(assistantConfigSchema.parse({ name: "Terminal only", instructions: "Work in the folder", tools: ["runTerminalCommand"] }));
  const chat = await createChat({ title: "Template workspace", assistantTemplateId: template.id });
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: grant.id } });
  const hash = contentHash(readFileSync(join(root, "README.md")));
  const calls: { prompt: string; tools: string[] }[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    calls.push({ prompt: JSON.stringify(options.prompt), tools: (options.tools ?? []).map(tool => tool.name) });
    const propose = calls.length === 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (propose) controller.enqueue({ type: "tool-call", toolCallId: "template-edit", toolName: "editProjectFile", input: JSON.stringify({ grantId: grant.id, path: "README.md", expectedHash: hash, edits: [{ oldText: "Old title", newText: "New title" }] }) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "Renamed." }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: propose ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const user = ui("template-user", "Rename the title");
  const proposed = await route.POST(request({ chatId: chat.id, messages: [user] }));
  assert.equal(proposed.status, 200);
  await wireText(proposed);
  assert.ok(["readProjectFile", "editProjectFile", "readTerminalLog"].every(name => calls[0].tools.includes(name)), "the terminal's file tools are offered");
  const statusLine = /Capability status \(internal context\): ([^.]*) are disabled by the current assistant template/.exec(calls[0].prompt)?.[1] ?? "";
  assert.match(statusLine, /webSearch/, "a tool the template left out is still reported");
  assert.doesNotMatch(statusLine, /readProjectFile|editProjectFile|readTerminalLog|runTerminalCommand/, "a tool the model was given is not reported as disabled");

  const saved = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const edit = decodePersistedAssistantToolMessage(saved.content)!.tools[0];
  const approval = { chatId: chat.id, messages: [user, { id: saved.clientMessageId ?? saved.id, role: "assistant", parts: [
    { type: "tool-editProjectFile", toolCallId: edit.toolCallId, state: "approval-responded", input: edit.input, approval: { id: edit.approval!.id, approved: true } },
  ] }] };
  writeFileSync(join(root, "AGENTS.md"), "0".repeat(1_000_000));
  const refused = await route.POST(request(approval));
  assert.equal(refused.status, 413);
  const failure = await refused.json();
  assert.equal(failure.error.code, "CONTEXT_LIMIT");
  assert.match(failure.error.message, /AGENTS\.md/);
  assert.equal(calls.length, 1, "the approval cannot send a provider request");
  assert.equal(readFileSync(join(root, "README.md"), "utf8"), "# Old title\n");

  writeFileSync(join(root, "AGENTS.md"), "Use a single H1 in the readme.\n");
  const resumed = await route.POST(request(approval));
  assert.equal(resumed.status, 200, "the template that offered the edit also allows approving it");
  assert.match(await wireText(resumed), /Renamed\./);
  assert.equal(readFileSync(join(root, "README.md"), "utf8"), "# New title\n");
});

for (const approvalRule of ["full", "ask"] as const) test(`updated instructions suppress concurrent stale edits before execution or approval under ${approvalRule}`, async t => {
  const { POST: update } = await import("@/app/api/chat/[id]/stream/route");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const paths = ["one.txt", "two.txt"];
  for (const path of paths) writeFileSync(join(root, path), "old");
  const grant = await createGrant({ path: root });
  const { id } = await db.chat.create({ data: { title: "Preserve originals", workspaceGrantId: grant.id, approvalRule } });
  const prompts: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    const first = prompts.length === 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ async start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) {
        started();
        await gate;
        for (const path of paths) controller.enqueue({ type: "tool-call", toolCallId: "edit-" + path.split(".")[0], toolName: "editProjectFile",
          input: JSON.stringify({ grantId: grant.id, path, expectedHash: contentHash(readFileSync(join(root, path))), edits: [{ oldText: "old", newText: "new" }] }) });
      } else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Keeping both." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const user = ui("original", "Replace old with new");
  const response = await route.POST(request({ chatId: id, messages: [user] }));
  assert.equal(response.status, 200);
  const reader = response.clone().body!.getReader();
  let target = "";
  while (!target) {
    const item = await reader.read();
    assert.ok(!item.done);
    target = /"target":"([^"]+)"/.exec(new TextDecoder().decode(item.value))?.[1] ?? "";
  }
  void reader.cancel();
  await entered;
  const instruction = { id: crypto.randomUUID(), target, text: "保留原件" };
  const post = (body: unknown, chatId = id) => update(request(body), { params: Promise.resolve({ id: chatId }) });
  try {
    assert.equal((await post({ ...instruction, role: "system" })).status, 400);
    assert.equal((await post(instruction, "other")).status, 409);
    assert.equal((await post(instruction)).status, 200);
    assert.equal((await post(instruction)).status, 200);
    assert.equal((await post({ ...instruction, text: "changed" })).status, 409);
  } finally { release(); }
  const wire = await wireText(response);
  assert.match(wire, /Keeping both/);
  assert.doesNotMatch(wire, /tool-approval-request/);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].split(instruction.text).length - 1, 1);
  assert.match(prompts[1], /user-instruction-changed/);
  for (const path of paths) assert.equal(readFileSync(join(root, path), "utf8"), "old");
  const reply = await db.message.findFirstOrThrow({ where: { chatId: id, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(reply.content)!;
  assert.deepEqual(saved.steering?.map(record => record.state), ["applied"]);
  assert.equal(saved.steering?.[0].textOffset, 0);
  assert.equal(saved.steering?.[0].toolCount, paths.length);
  assert.equal(saved.steering?.[0].reasoningOffset, 0);
  assert.equal((await post(instruction)).status, 409);
  await wireText(await route.POST(request({ chatId: id, messages: [user], storedHistory: true, trigger: "regenerate-message", messageId: reply.id })));
  assert.match(prompts[2], /保留原件/);
  await wireText(await route.POST(request({ chatId: id, messages: [ui("follow-up", "What changed?")], storedHistory: true })));
  assert.match(prompts[3], /保留原件/);
});

test("a revision keeps provider order when the second text block produces the first delta", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  const { savedAnswerText, savedFinalStepText } = await import("@/lib/ai/answer-text");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const { id: chatId } = await db.chat.create({ data: { title: "Interleaved revision" } });
  const prompts: LanguageModelV3Prompt[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(options.prompt);
    const first = prompts.length === 1;
    if (first) {
      const state = currentTurn()!.steering!;
      assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text: "Use a heading." }));
    }
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" });
      if (prompts.length === 2) {
        controller.enqueue({ type: "text-start", id: "b" });
        controller.enqueue({ type: "text-delta", id: "b", delta: "ings" });
        controller.enqueue({ type: "text-delta", id: "a", delta: "## Find" });
        controller.enqueue({ type: "text-end", id: "b" });
      } else controller.enqueue({ type: "text-delta", id: "a", delta: first ? "Draft 📝." : "OK." });
      controller.enqueue({ type: "text-end", id: "a" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      controller.close();
    } }) };
  });
  const send = async (id: string) => wireText(await route.POST(request({ chatId, storedHistory: true, messages: [ui(id, id)] })));
  const wire = await send("draft");
  assert.match(wire, /"state":"applied"/);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(row.content)!;
  assert.equal(saved.text, "Draft 📝.## Findings");
  assert.equal(saved.steering?.[0].textOffset, "Draft 📝.".length);
  assert.equal(savedFinalStepText(saved), "## Findings");
  assert.deepEqual(savedAnswerText(saved), { earlier: "Draft 📝.", body: "## Findings",
    full: "Draft 📝.\n\n## Findings", sections: ["Draft 📝.", "## Findings"] });
  await send("follow-up");
  const replay = prompts[2].filter(item => item.role === "assistant").flatMap(item =>
    typeof item.content === "string" ? [item.content] : item.content.flatMap(part => part.type === "text" ? [part.text] : []));
  // Plain assistant history joins the provider's steps with a newline.
  assert.deepEqual(replay, ["Draft 📝.\n## Findings"]);
});

test("an update takes precedence over automatically continuing a truncated answer", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  const { CONTINUE_INSTRUCTION } = await import("@/lib/models/continuation");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const { id: chatId } = await db.chat.create({ data: { title: "Revise instead of continuing" } });
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    const first = prompts.length === 1;
    if (first) {
      const state = currentTurn()!.steering!;
      assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text: "只给一句话" }));
    }
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) {
        controller.enqueue({ type: "reasoning-start", id: "plan" });
        controller.enqueue({ type: "reasoning-delta", id: "plan", delta: "Original plan." });
        controller.enqueue({ type: "reasoning-end", id: "plan" });
      }
      controller.enqueue({ type: "text-start", id: "answer" });
      controller.enqueue({ type: "text-delta", id: "answer", delta: first ? "Initial draft" : "Short version." });
      controller.enqueue({ type: "text-end", id: "answer" });
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "length" : "stop", raw: undefined }, usage });
      controller.close();
    } }) };
  });
  const wire = await wireText(await route.POST(request({ chatId, messages: [ui("draft", "Write a report")] })));
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[1].includes(CONTINUE_INSTRUCTION));
  assert.match(prompts[1], /Initial draft/);
  assert.equal(prompts[1].split("只给一句话").length - 1, 1);
  assert.match(wire, /"state":"applied"/);
  assert.match(wire, /Short version/);
  const reply = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(reply.content)!;
  const offset = saved.steering?.[0].textOffset;
  const sample = wire.match(/"reasoningElapsedMs":(\d+)/);
  assert.ok(sample, "reasoning time arrives before the final response");
  assert.equal(Number(sample[1]), saved.steering?.[0].thinkingMs);
  assert.equal(saved.steering?.[0].reasoningOffset, "Original plan.".length);
  assert.equal(saved.steering?.[0].thinkingKind, "full");
  assert.equal(saved.thinking?.tailKind, null);
  assert.equal(offset, "Initial draft".length);
  assert.equal(saved.text.slice(0, offset), "Initial draft");
  assert.equal(saved.text.slice(offset).trim(), "Short version.");

  const { PATCH } = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const patched = await PATCH(new NextRequest("http://localhost/api/messages", {
    method: "PATCH", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ content: "Write a short report", expectedTailId: reply.clientMessageId ?? reply.id }),
  }), { params: Promise.resolve({ id: chatId, messageId: "draft" }) });
  assert.equal(patched.status, 200);
  const { historyRevision } = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
  const regenerated = await route.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "draft",
    messages: [ui("draft", "Write a short report")], expectedEdit: { historyRevision, tailId: reply.clientMessageId ?? reply.id } }));
  assert.equal(regenerated.status, 200);
  await wireText(regenerated);
  assert.equal(prompts[2].split("只给一句话").length - 1, 1);
  const updated = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const inherited = decodePersistedAssistantToolMessage(updated.content)?.steering?.[0];
  assert.equal(inherited?.textOffset, 0);
  assert.equal(inherited?.toolCount, 0);
  assert.equal(inherited?.reasoningOffset, 0);
  assert.equal(inherited?.thinkingMs, undefined);
  assert.equal(inherited?.thinkingKind, undefined);
});

test("an update after approval keeps the first write and requires a fresh decision on the revised target", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const names = ["changed.txt", "original.txt", "copy.txt"];
  const update = "保留原件，改副本。" + "文件说明".repeat(130) + "不要覆盖原件。";
  for (const name of names) writeFileSync(join(root, name), "before\n");
  const grant = await createGrant({ path: root });
  const { id: chatId } = await db.chat.create({ data: { title: "Updated plan", workspaceGrantId: grant.id, approvalRule: "ask" } });
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    const path = names[prompts.length];
    prompts.push(JSON.stringify(options.prompt));
    if (path === "original.txt") {
      const state = currentTurn()!.steering!;
      assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text: update }));
    } else if (prompts.length === 4) {
      const state = currentTurn()!.steering!;
      const run = await db.agentRun.findFirstOrThrow({ where: { chatId, status: "running" } });
      assert.equal(run.goal, "Change the files\n[User update] " + update);
      assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text: "只报告结果" }));
    }
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (path) {
        controller.enqueue({ type: "reasoning-start", id: "file" });
        controller.enqueue({ type: "reasoning-delta", id: "file", delta: "  " + path + " 📝\n" });
        controller.enqueue({ type: "reasoning-end", id: "file" });
      }
      if (path === "changed.txt" || path === "original.txt") {
        controller.enqueue({ type: "text-start", id: "intro" });
        controller.enqueue({ type: "text-delta", id: "intro", delta: path === "changed.txt" ? "Before.\n\n" : "After." });
        controller.enqueue({ type: "text-end", id: "intro" });
      }
      if (path === "original.txt") controller.enqueue({ type: "tool-call", toolCallId: "stale-read", toolName: "readProjectFile",
        input: JSON.stringify({ grantId: grant.id, path }) });
      if (path) controller.enqueue({ type: "tool-call", toolCallId: path, toolName: "editProjectFile",
        input: JSON.stringify({ grantId: grant.id, path, expectedHash: contentHash(Buffer.from("before\n")), content: "after\n" }) });
      else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Done." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: path ? "tool-calls" : "stop", raw: path ? "tool_calls" : "stop" }, usage });
      controller.close();
    } }) };
  });
  const user = ui("edit", "Change the files");
  const submit = (decision?: unknown) => route.POST(request({ chatId, storedHistory: true, messages: decision ? [user, decision] : [user] }));
  await wireText(await submit());
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = async () => decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: row.id } })).content)!;
  const approve = (tool: NonNullable<Awaited<ReturnType<typeof saved>>>["tools"][number]) => submit({
    role: "assistant", id: row.clientMessageId ?? row.id, parts: [{ type: "tool-editProjectFile", toolCallId: tool.toolCallId,
      state: "approval-responded", input: tool.input, approval: { id: tool.approval!.id, approved: true } }],
  });
  const first = (await saved()).tools[0];
  assert.equal(first.state, "approval-requested");
  assert.match(first.toolCallId, /^call_/);
  const resumed = await approve(first);
  const result = await wireText(resumed);
  assert.equal(resumed.status, 200, result);
  assert.match(result, /"state":"applied"/);
  const current = await saved();
  assert.deepEqual(current.tools.map(tool => tool.state), ["output-available", "output-available", "output-available", "approval-requested"]);
  assert.equal((current.tools[2].output as { skipped: string }).skipped, "user-instruction-changed");
  assert.equal((current.tools[1].output as { skipped: string }).skipped, "user-instruction-changed");
  assert.equal(current.text.slice(0, current.steering?.[0].textOffset), "Before.\n\nAfter.");
  const beforeUpdate = "changed.txt 📝\n  original.txt 📝\n";
  assert.equal(current.steering?.[0].toolCount, 3);
  assert.equal(current.steering?.[0].reasoningOffset, beforeUpdate.length);
  assert.equal(current.steering?.[0].thinkingKind, "full");
  assert.equal(current.thinking?.tailKind, "full");
  assert.equal(current.reasoning?.slice(0, current.steering?.[0].reasoningOffset), beforeUpdate);
  assert.deepEqual(current.steering?.map(item => [item.state, item.started]), [["applied", ["editProjectFile"]]]);
  assert.match(prompts[2], /保留原件，改副本/);
  const contents = () => names.map(path => readFileSync(join(root, path), "utf8").trim());
  assert.deepEqual(contents(), ["after", "before", "before"]);
  const revised = current.tools[3];
  assert.notEqual(revised.approval?.id, first.approval?.id);
  assert.equal((await approve({ ...revised, approval: first.approval })).status, 409);
  assert.deepEqual(contents(), ["after", "before", "before"]);
  await wireText(await approve(revised));
  assert.match(prompts[3], /保留原件，改副本/);
  assert.deepEqual(contents(), ["after", "before", "after"]);
  assert.equal(prompts[4].split(update).length - 1, 1);
  assert.equal(prompts[4].split("只报告结果").length - 1, 1);
  const final = await saved();
  assert.deepEqual(final.steering?.slice(0, 1), current.steering);
  assert.equal(final.steering?.[1].state, "applied");
  assert.equal(final.steering?.[1].toolCount, 4);
  assert.deepEqual(final.steering?.[1].started, ["editProjectFile"], "a skipped read was never started");
  assert.equal(final.steering?.[1].reasoningOffset, (beforeUpdate + "  copy.txt 📝\n").length);
  assert.equal(final.steering?.[1].thinkingKind, "full");
  assert.equal(final.steering?.[1].thinkingMs, final.thinking?.durationMs);
  assert.equal(final.thinking?.tailKind, null);
  assert.ok(final.runId);
  const run = await db.agentRun.findFirstOrThrow({ where: { id: final.runId, chatId, status: "succeeded" } });
  assert.equal(run.goal, "Change the files\n[User update] " + update + "\n[User update] 只报告结果");
});

test("file discovery uses the original request and all applied instructions in the current turn", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  writeFileSync(join(root, "report.txt"), "test");
  const { id: chatId } = await db.chat.create({ data: { title: "Find report", approvalRule: "full" } });
  let step = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const current = step++;
    if (current === 0) {
      const state = currentTurn()!.steering!;
      for (const text of ["Only in " + root, "List the result without reading the file."])
        assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text }));
    }
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (current === 1) controller.enqueue({ type: "tool-call", toolCallId: "find", toolName: "findExternalProjectFiles",
        input: JSON.stringify({ name: "report.txt", directory: root }) });
      else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: current ? "Done." : "Looking." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: current === 1 ? "tool-calls" : "stop", raw: current === 1 ? "tool_calls" : "stop" }, usage });
      controller.close();
    } }) };
  });
  const user = ui("find", "Locate report.txt");
  const wire = await wireText(await route.POST(request({ chatId, storedHistory: true, messages: [user] })));
  const reply = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const tool = decodePersistedAssistantToolMessage(reply.content)!.tools[0];
  assert.equal(tool.state, "approval-requested", wire);
  const resumed = await wireText(await route.POST(request({ chatId, storedHistory: true, messages: [user, {
    id: reply.clientMessageId ?? reply.id, role: "assistant", parts: [{ type: "tool-findExternalProjectFiles", toolCallId: tool.toolCallId,
      input: tool.input, state: "approval-responded", approval: { id: tool.approval!.id, approved: true } }],
  }] })));
  const latest = await db.message.findUniqueOrThrow({ where: { id: reply.id } });
  const saved = decodePersistedAssistantToolMessage(latest.content)!;
  assert.equal((saved.tools[0]?.output as { status?: string })?.status, "found", resumed);
});

test("a common-folder search visits only the confirmed directory and a denial reveals no paths", async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-edit-chat-"))); roots.push(root);
  const name = "桌面壁纸.png";
  const downloads = join(root, "downloads");
  for (const location of ["downloads", "desktop", "documents"]) {
    const folder = join(root, location);
    mkdirSync(folder);
    writeFileSync(join(folder, name), "private file contents");
    const key = `RIA_USER_${location.toUpperCase()}`, previous = process.env[key];
    process.env[key] = folder;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const walk = t.mock.method(fs, "opendir");
  syncBuiltinESMExports();
  t.after(() => { walk.mock.restore(); syncBuiltinESMExports(); });
  t.after(compactionsSettled);
  const visited = () => walk.mock.calls.map(call => call.arguments[0]).filter(path => String(path).startsWith(root));
  let propose = true;
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async ({ prompt }: { prompt: LanguageModelV3Prompt }) => {
    prompts.push(JSON.stringify(prompt));
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (propose) controller.enqueue({ type: "tool-call", toolCallId: "find", toolName: "findExternalProjectFiles",
        input: JSON.stringify({ name, location: "downloads" }) });
      else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Done." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: propose ? "tool-calls" : "stop", raw: undefined }, usage });
      controller.close();
      propose = false;
    } }) };
  });
  for (const [text, approved] of [
    ["Busca 桌面壁纸.png solo en el escritorio, no en Descargas.", false],
    ["在下载文件夹找桌面壁纸.png，别搜桌面。", true],
    ["Busca 桌面壁纸.png solo en Descargas.", true],
  ] as const) {
    const { id: chatId } = await db.chat.create({ data: { title: "Locate", approvalRule: "full" } });
    const user = ui(crypto.randomUUID(), text);
    const post = (part?: unknown) => route.POST(request({ chatId, messages: part ? [user, part] : [user], storedHistory: true }));
    propose = true;
    walk.mock.resetCalls();
    const wire = await wireText(await post());
    const reply = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
    const tool = decodePersistedAssistantToolMessage(reply.content)!.tools[0];
    assert.equal(tool.state, "approval-requested", wire);
    assert.ok(wire.includes(JSON.stringify(tool.input)), wire);
    assert.deepEqual(visited(), []);
    const decision = { id: reply.clientMessageId ?? reply.id, role: "assistant", parts: [{
      type: "tool-findExternalProjectFiles", toolCallId: tool.toolCallId, input: tool.input,
      state: "approval-responded", approval: { id: tool.approval!.id, approved },
    }] };
    if (approved) {
      process.env.RIA_USER_DOWNLOADS = join(root, "desktop");
      const stale = await post(decision);
      assert.equal(stale.status, 409, await stale.text());
      assert.deepEqual(visited(), []);
      process.env.RIA_USER_DOWNLOADS = downloads;
    }
    const resumed = await post(decision);
    assert.equal(resumed.status, 200, await resumed.clone().text());
    const result = await wireText(resumed);
    assert.deepEqual(visited(), approved ? [downloads] : [], result);
    const sent = prompts.at(-1)!;
    assert.equal(sent.includes(JSON.stringify(join(downloads, name))), approved, result);
    if (!approved) assert.ok(!sent.includes(basename(root)));
    assert.doesNotMatch(sent, /private file contents/);
  }
});
