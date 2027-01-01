import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePersistedUserMessage } from "@/lib/ai/ui-message";
import { chatApi, createChatTransport, filesToUploadParts, persistConversationMessage } from "@/features/chat/api-client";
import { parseModelRefValue, resolveChatPreferences, resolveComposerModel } from "@/features/chat/preferences";
import { modelChoiceLabels } from "@/features/models/model-label";
import { modelLibraryItemSchema, modelRefKey } from "@/lib/models/preferences-schema";
import { fixtureLibraryItem } from "../helpers/model-fixture";
import { canRegenerateInChat, directReplyKind, editRequiresResend, mapStoredMessagesToUI, mergeConversationReceipt, type ChatSummary } from "@/features/chat/page-utils";
import type { ChatTransport, UIMessage } from "ai";
import { ConversationSession, DRAFT_CHAT } from "@/features/chat/conversation-session";
import { draftValue, snapshotDraft } from "@/features/chat/draft";
import { imageDraftSelection, imageEditFor } from "@/features/chat/image-draft";
import { runMediaGeneration } from "@/features/chat/use-media-generation";

const editor = { providerId: "openai", modelId: "gpt-image-1" } as const;
const editInputs = () => ["source", "style", "mask"].map(name => ({
  type: "file" as const, mediaType: "image/png", url: "/api/media/" + name,
}));
const editSession = (id: string) => new ConversationSession(id, {} as ChatTransport<UIMessage>, { history: "ready" });

test("restored masks require their original model and source, and never enter the chat queue", () => {
  const session = editSession("art");
  const attachments = editInputs();
  const imageEdit = imageEditFor(editor.modelId, attachments, { maskIndex: 2, aspectRatio: "3:2", quality: "high", outputFormat: "webp" });
  session.setDraft({ text: "Edit", attachments, imageEdit }, { persist: false });
  session.setDraft(current => ({ ...current, attachments: [attachments[0], attachments[2]] }), { persist: false });
  const restored = snapshotDraft({ current: draftValue(session.getSnapshot().draft) })!;
  assert.deepEqual(imageDraftSelection(restored.imageEdit, restored.attachments, editor).options,
    { maskIndex: 1, aspectRatio: "3:2", quality: "high", outputFormat: "webp" });
  for (const model of [null, { ...editor, modelId: "other" }, { ...editor, providerId: "openrouter" as const },
    { ...editor, providerId: "gateway-10000000-0000-4000-8000-000000000001" as const }]) {
    assert.deepEqual(imageDraftSelection(restored.imageEdit, restored.attachments, model), { blocked: true, options: undefined });
  }
  assert.equal(session.queueDraft(), false);
  session.setDraft(current => ({ ...current, attachments: current.attachments.slice(1) }), { persist: false });
  const detached = session.getSnapshot().draft;
  assert.equal(imageDraftSelection(detached.imageEdit, detached.attachments, editor).blocked, true);
  assert.equal(detached.imageEdit?.mask?.index, 0);
  session.setDraft(current => ({ ...current, attachments: [] }), { persist: false });
  session.setDraft(current => ({ ...current, attachments }), { persist: false });
  assert.equal(session.getSnapshot().draft.imageEdit?.mask, undefined);
  assert.equal(session.getSnapshot().draft.imageEdit?.quality, "high");
  const damaged = snapshotDraft({ current: JSON.stringify({ ...restored, attachments: [null, ...restored.attachments] }) })!;
  assert.equal(imageDraftSelection(damaged.imageEdit, damaged.attachments, editor).blocked, true);
});

for (const incoming of ["none", "local", "other window"]) test(`first image failure restores the edit only to an empty new conversation (new input: ${incoming})`, async t => {
  const storage = new Map<string, string>();
  const browser = globalThis as { window?: unknown };
  const previous = browser.window;
  browser.window = { localStorage: {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } };
  t.after(() => { if (previous === undefined) delete browser.window; else browser.window = previous; });
  const session = editSession(DRAFT_CHAT), target = editSession("canvas");
  session.hydrate(); target.hydrate();
  const attachments = editInputs();
  const draft = { text: "Retouch", attachments, imageEdit: imageEditFor(editor.modelId, attachments, { quality: "high", maskIndex: 2 }) };
  session.setDraft(draft);
  let submitted;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url !== "/api/image") return Response.json({ data: body }, { status: 201 });
    submitted = body;
    if (incoming === "local") target.setDraft({ text: "New local edit", attachments: [] });
    if (incoming === "other window") editSession("canvas").setDraft({ text: "New remote edit", attachments: [] });
    return Response.json({ error: { message: "Offline" } }, { status: 503 });
  });
  await runMediaGeneration({
    session, draft, uploadParts: attachments, content: draft.text, model: editor,
    beginDirect: kind => session.beginDirect(kind, async () => target), isVisible: owner => owner === target,
    loadChats: async () => {}, setPageError: () => {},
  });
  assert.equal(submitted.maskIndex, 2);
  assert.equal(submitted.quality, "high");
  const reopened = editSession("canvas");
  reopened.hydrate();
  const result = reopened.getSnapshot().draft;
  if (incoming === "none") {
    assert.equal(result.text, draft.text);
    assert.equal(result.imageEdit?.mask?.index, 2);
    assert.equal(result.imageEdit?.quality, "high");
    assert.equal(session.hasDraft, false);
  } else {
    assert.equal(result.text, incoming === "local" ? "New local edit" : "New remote edit");
    assert.equal(result.attachments.length, 0);
    assert.equal(session.getSnapshot().draft, draft);
  }
});

test("a retired gateway mode is identified without replacing its saved reference or disabling the remaining mode", () => {
  const saved = { providerId: "gateway-10000000-0000-4000-8000-000000000001", modelId: "team:shared" } as const;
  const replacement = { ...saved, providerId: "gateway-10000000-0000-4000-8000-000000000002" } as const;
  const original = modelLibraryItemSchema.parse(fixtureLibraryItem(saved.modelId, ["chat", "image"], {
    ...saved, name: "Team · shared", unavailableModes: ["chat"],
  }));
  const library = [original, { ...original, ...replacement, unavailableModes: [] }];
  const preferences = resolveChatPreferences({ modelMode: "chat", selectedChatModel: saved, selectedImageModel: saved },
    { modelMode: "chat", selectedChatModel: replacement, selectedImageModel: replacement });
  assert.deepEqual(preferences.selectedChatModel, saved);
  assert.deepEqual(parseModelRefValue(modelRefKey(replacement)), replacement);
  const [oldLabel, newLabel] = library.map(modelChoiceLabels(library, "chat"));
  assert.notEqual(oldLabel, newLabel);
  assert.match(oldLabel, /连接已移除/);
  assert.doesNotMatch(newLabel, /连接已移除/);
  const options = { attempted: false, fixedByTemplate: false };
  const chat = resolveComposerModel(preferences.selectedChatModel, "chat", library, options);
  assert.equal(chat.available, undefined);
  assert.equal(chat.hint?.action, "choose");
  assert.equal(chat.hint?.text, oldLabel);
  assert.equal(resolveComposerModel(preferences.selectedImageModel, "image", library, options).available, original);
  assert.deepEqual(resolveComposerModel(saved, "chat", null, options), {});
  assert.equal(resolveComposerModel(saved, "chat", [], options).hint?.action, "add");
  assert.doesNotMatch(modelChoiceLabels(library, "image")(original), /连接已移除/);
});

test("restored image models and alternative choices must satisfy the same endpoint constraints", () => {
  const editor = modelLibraryItemSchema.parse(fixtureLibraryItem("edit", ["image"], {
    imageConstraints: { minReferences: 1 }, endpointImageInput: null,
  }));
  const unsupported = modelLibraryItemSchema.parse(fixtureLibraryItem("vector", ["image"], {
    imageConstraints: { outputSupported: false },
  }));
  const options = { attempted: false, fixedByTemplate: false };
  const result = resolveComposerModel(editor, "image", [editor, unsupported], options);
  assert.equal(result.available, undefined);
  assert.equal(result.hint?.action, "add");
  assert.match(result.hint!.text, /参考图端点/);
  const verified = { ...editor, endpointImageInput: true };
  assert.equal(resolveComposerModel(unsupported, "image", [verified, unsupported], options).hint?.action, "choose");
  assert.equal(resolveComposerModel(editor, "image", [verified], options).available, verified);
});

test("chat API client preserves actionable API errors and handles non-JSON failures", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code: "RATE_LIMITED", message: "Too many requests", details: { retryAfterSeconds: 12 } } }, { status: 429 }));
  await assert.rejects(chatApi.listConversations(), /12 秒后可重试/);
  t.mock.method(globalThis, "fetch", async () => new Response("Bad gateway", { status: 502 }));
  await assert.rejects(chatApi.listMessages("chat"), /读取历史消息失败/);
});

test("chat transport bounds loaded history while retaining the active turn and regeneration metadata", async (t) => {
  let sent;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(new Headers(options.headers).get("X-RiA-Workspace"), "original");
    sent = JSON.parse(options.body);
    return new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const messages: UIMessage[] = Array.from({ length: 125 }, (_, i) => ({ id: `message-${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: `text-${i}` }] }));
  messages[121].metadata = { unconfirmedResultFor: "message-120" };
  const transport = createChatTransport("chat");
  await transport.sendMessages({ chatId: "sdk-chat", messages, trigger: "regenerate-message", messageId: "message-124", abortSignal: undefined,
    body: { model: { providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" }, mode: "chat" } });
  assert.equal(sent.messages.length, 100);
  assert.equal(sent.messages.some(row => row.id === "message-121"), false);
  assert.equal(sent.messages.at(-1).id, "message-124");
  assert.equal(sent.messageId, "message-124");
  assert.equal(sent.trigger, "regenerate-message");
  assert.equal(sent.storedHistory, true);
  assert.equal(sent.chatId, "chat");
  assert.equal(sent.manualToolsOnly, undefined);
  // The transport names the model by provider as well as id; a bare id is not
  // a model the server would accept.
  assert.deepEqual(sent.model, { providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" });
  assert.equal(sent.mode, "chat");
  assert.equal(messages.length, 125);
});

test("conversation detail lookup distinguishes missing records from transient failures", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code: "NOT_FOUND", message: "Missing" } }, { status: 404 }));
  assert.deepEqual(await chatApi.getConversation("missing"), { data: null });
  t.mock.method(globalThis, "fetch", async () => new Response("Failed", { status: 500 }));
  await assert.rejects(chatApi.getConversation("existing"), /读取会话失败/);
});

test("late rename, pin and workspace receipts apply only their fields to an existing conversation", () => {
  const before: ChatSummary = { id: "A", title: "Original", pinned: false, lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 1,
    workspaceGrantId: "old", modelPreferences: { modelMode: "image" } };
  const latest: ChatSummary = { ...before, updatedAt: "2026-09-01T00:04:00Z", modelPreferences: { modelMode: "chat" }, answering: true };
  const other = { ...before, id: "B" };
  let rows = mergeConversationReceipt([latest, other], before, { ...before, title: "New title", updatedAt: "2026-09-01T00:03:00Z" }, "title");
  rows = mergeConversationReceipt(rows, before, { ...before, pinned: true, updatedAt: "2026-09-01T00:02:00Z" }, "pinned");
  rows = mergeConversationReceipt(rows, before, { ...before, workspaceGrantId: "new", updatedAt: "2026-09-01T00:01:00Z" }, "workspaceGrantId");
  assert.deepEqual(rows, [{ ...latest, title: "New title", pinned: true, workspaceGrantId: "new" }, other]);
  const stale = { ...before, title: "Stale title", updatedAt: "2026-09-01T00:01:00Z" };
  assert.deepEqual(mergeConversationReceipt(rows, before, stale, "title"), rows);
  assert.deepEqual(mergeConversationReceipt([other], before, stale, "title"), [other]);
  assert.deepEqual(mergeConversationReceipt(rows, before, { ...stale, id: "B" }, "title"), rows);
});

const originalAssistant = {
  templateId: "writer", templateRevision: 1, name: "Writer", description: "", instructions: "Write",
  model: { providerId: "openrouter" as const, modelId: "first" }, tools: ["readProjectFile"], collections: ["notes"], usesMemory: true,
};
const templatedChat: ChatSummary = { id: "A", title: "Writer", assistantConfig: originalAssistant, ephemeral: false,
  documentScope: "notes", lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 1 };
const applied: ChatSummary = { ...templatedChat, updatedAt: "2026-09-01T00:01:00Z", title: "Reviewer", ephemeral: true, documentScope: "reviews",
  assistantConfig: { ...originalAssistant, templateId: "reviewer", name: "Reviewer", usesMemory: false, collections: ["reviews"],
    model: { providerId: "openrouter", modelId: "second" } } };

for (const clear of [false, true]) test(`a late assistant ${clear ? "removal" : "selection"} survives a fresh list and a newer pin`, () => {
  const reloaded: ChatSummary = JSON.parse(JSON.stringify(templatedChat));
  reloaded.assistantConfig!.model = { modelId: "first", providerId: "openrouter" };
  const saved = clear ? { ...templatedChat, assistantConfig: null, documentScope: "", title: "New Chat", updatedAt: applied.updatedAt } : applied;
  const pin = { ...saved, pinned: true, updatedAt: "2026-09-01T00:02:00Z" };
  const rows = mergeConversationReceipt([reloaded], reloaded, pin, "pinned");
  assert.deepEqual(mergeConversationReceipt(rows, templatedChat, saved, "assistantConfig"), [pin]);
  const current = { ...rows[0], title: "Manual title", unread: true };
  assert.deepEqual(mergeConversationReceipt([current], templatedChat, saved, "assistantConfig"),
    [{ ...pin, title: current.title, unread: true }]);
});

test("a superseded assistant selection cannot mix its scope and memory settings into a newer template", () => {
  for (const assistantConfig of [
    { ...originalAssistant, templateId: "other", templateRevision: 2 },
    { ...originalAssistant, instructions: "Revised", tools: [] },
    { ...originalAssistant, model: { ...originalAssistant.model, modelId: "revised" } },
    null,
  ]) {
    const current = { ...templatedChat, assistantConfig, updatedAt: "2026-09-01T00:02:00Z" };
    assert.deepEqual(mergeConversationReceipt([current], templatedChat, applied, "assistantConfig"), [current]);
  }
});

test("read acknowledgments never clear newer messages or roll back model choices", () => {
  const before: ChatSummary = { id: "A", title: "Chat", lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 2,
    unread: true, modelPreferences: { modelMode: "image" } };
  const saved = { ...before, unread: false, updatedAt: "2026-09-01T00:01:00Z" };
  const selected: ChatSummary = { ...before, modelPreferences: { modelMode: "chat" } };
  assert.deepEqual(mergeConversationReceipt([selected], before, saved, "unread"), [{ ...selected, unread: false, updatedAt: saved.updatedAt }]);
  for (const arrival of [{ updatedAt: "2026-09-01T00:02:00Z" }, { lastMessageAt: "2026-09-01T00:02:00Z" }, { messageCount: 3 }]) {
    const unread = { ...selected, ...arrival };
    assert.deepEqual(mergeConversationReceipt([unread], before, saved, "unread"), [unread]);
  }
});

test("a conditional read receipt survives later preference updates only at the acknowledged position", async t => {
  const before: ChatSummary = { id: "A", title: "Chat", lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 2, unread: true };
  const saved = { ...before, unread: false, updatedAt: "2026-09-01T00:01:00Z" };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/conversations/A");
    assert.deepEqual(JSON.parse(options.body), { unread: false, readThrough: { lastMessageAt: before.lastMessageAt, messageCount: 2 } });
    return Response.json({ data: saved });
  });
  const { data } = await chatApi.markRead(before);
  const selected: ChatSummary = { ...before, modelPreferences: { modelMode: "chat" }, updatedAt: "2026-09-01T00:02:00Z" };
  assert.deepEqual(mergeConversationReceipt([selected], before, data, "readThrough"), [{ ...selected, unread: false }]);
  for (const arrival of [{ lastMessageAt: "2026-09-01T00:03:00Z" }, { messageCount: 3 }, { messageCount: 1 }]) {
    const newer = { ...selected, ...arrival };
    assert.deepEqual(mergeConversationReceipt([newer], before, data, "readThrough"), [newer]);
    assert.deepEqual(mergeConversationReceipt([newer], before, { ...data, ...arrival }, "readThrough"), [newer]);
    assert.deepEqual(mergeConversationReceipt([selected], before, newer, "readThrough"), [selected]);
  }
});

test("a later pin receipt does not discard a queued model change after its predecessor was saved", () => {
  const first: ChatSummary = { id: "A", title: "Chat", lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 1,
    modelPreferences: { modelMode: "chat", selectedChatModel: { providerId: "openrouter", modelId: "first" } } };
  const next: ChatSummary = { ...first, updatedAt: "2026-09-01T00:02:00Z",
    modelPreferences: { modelMode: "chat", selectedChatModel: { providerId: "openrouter", modelId: "second" } } };
  const pinned: ChatSummary = { ...first, updatedAt: "2026-09-01T00:03:00Z", pinned: true,
    modelPreferences: { selectedChatModel: { modelId: "first", providerId: "openrouter" }, modelMode: "chat" } };
  assert.deepEqual(mergeConversationReceipt([pinned], first, next, "modelPreferences"), [{ ...pinned, modelPreferences: next.modelPreferences }]);
  const changed: ChatSummary = { ...pinned, modelPreferences: { ...first.modelPreferences, selectedImageModel: { providerId: "openrouter", modelId: "picture" } } };
  assert.deepEqual(mergeConversationReceipt([changed], first, next, "modelPreferences"), [changed]);
});

test("a model selection reconciliation restores or clears the queue review flag with its preferences", () => {
  const row: ChatSummary = { id: "A", title: "Chat", lastMessageAt: "2026-09-01T00:00:00Z", messageCount: 1,
    modelPreferences: { modelMode: "chat" } };
  const paused = { ...row, queueNeedsReview: true };
  assert.deepEqual(mergeConversationReceipt([row], row, paused, "modelPreferences"), [paused]);
  assert.deepEqual(mergeConversationReceipt([paused], paused, row, "modelPreferences"), [row]);
  assert.deepEqual(mergeConversationReceipt([paused], paused, row, "title"), [paused]);
});

test("a historical video survives an edit of its prompt while later chat turns remain editable in place", () => {
  const video = { type: "video-result", text: "Saved clip", modelId: "old", assetId: "clip" };
  const { uiMessages, videoMap, imageMap } = mapStoredMessagesToUI([
    { id: "prompt", role: "user", content: "A mountain", clientMessageId: null },
    { id: "result", role: "assistant", content: `__VIDEO_RESULT__:${JSON.stringify(video)}`, clientMessageId: "client" },
  ]);
  assert.deepEqual(videoMap, { client: "/api/media/clip" });
  assert.deepEqual(uiMessages[1].parts, [{ type: "text", text: "Saved clip" }]);
  const media = { images: imageMap, videos: videoMap };
  assert.equal(editRequiresResend(uiMessages, "prompt", "chat", media), true);
  const continued: UIMessage[] = [...uiMessages, { id: "next", role: "user", parts: [] }, { id: "reply", role: "assistant", parts: [] }];
  assert.equal(editRequiresResend(continued, "next", "chat", media), false);
});

test("an image-mode edit starts a new request and a direct picture keeps its original prompt in chat", () => {
  const question = { id: "prompt", role: "user" as const, content: "Draw a tree", clientMessageId: null };
  const answer = { id: "answer", role: "assistant" as const, content: "A tree", clientMessageId: null };
  const plain = mapStoredMessagesToUI([question, answer]);
  const media = { images: plain.imageMap, videos: plain.videoMap };
  assert.equal(editRequiresResend(plain.uiMessages, question.id, "image", media), true);
  assert.equal(editRequiresResend(plain.uiMessages, question.id, "chat", media), false);
  const content = "__IMAGE_RESULT__:" + JSON.stringify({ type: "image-result", modelId: "image/model", text: "A picture", assetId: "picture" });
  const direct = mapStoredMessagesToUI([question, { ...answer, content }]);
  assert.equal(editRequiresResend(direct.uiMessages, question.id, "chat", { images: direct.imageMap, videos: direct.videoMap }), true);
});

test("unavailable historical videos cannot expose the stored payload or request a legacy URL", () => {
  const question = { id: "prompt", role: "user" as const, clientMessageId: null, content: "Scene" };
  for (const payload of ["{broken", JSON.stringify({ type: "video-result", modelId: "old", text: "Scene" }),
    JSON.stringify({ type: "video-result", modelId: "old", text: "Scene", assetId: {}, videoUrl: "/generated-videos/missing.mp4" }),
    JSON.stringify({ type: "video-result", modelId: "old", text: "Scene", videoUrl: "/generated-videos/missing.mp4" })]) {
    const { uiMessages, imageMap, videoMap } = mapStoredMessagesToUI([question,
      { id: "reply", role: "assistant", clientMessageId: null, content: "__VIDEO_RESULT__:" + payload }]);
    assert.equal(videoMap.reply, "");
    assert.doesNotMatch(JSON.stringify(uiMessages[1].parts), /__VIDEO_RESULT__|generated-videos/);
    assert.equal(editRequiresResend(uiMessages, question.id, "chat", { images: imageMap, videos: videoMap }), true);
  }
});

test("a malformed picture receipt preserves its prompt without showing the raw payload", () => {
  const { uiMessages, imageMap, videoMap } = mapStoredMessagesToUI([
    { id: "prompt", role: "user", clientMessageId: null, content: "Draw this" },
    { id: "reply", role: "assistant", clientMessageId: null, content: "__IMAGE_RESULT__:{broken" },
  ]);
  assert.equal(imageMap.reply, "");
  assert.doesNotMatch(JSON.stringify(uiMessages[1].parts), /__IMAGE_RESULT__|broken/);
  assert.equal(editRequiresResend(uiMessages, "prompt", "chat", { images: imageMap, videos: videoMap }), true);
});

test("failed video replies remain text without exposing retry or replacing their question", () => {
  const question = { id: "question", role: "user" as const, clientMessageId: null, content: "Old request" };
  for (const failure of ["视频生成失败，请稍后重试。", "VideoGeneration failed. Please try again later."]) {
    const reply = { id: "reply", role: "assistant" as const, clientMessageId: null, status: "error" as const, content: failure };
    const { uiMessages, videoMap } = mapStoredMessagesToUI([question, reply]);
    assert.deepEqual(videoMap, {});
    assert.deepEqual(uiMessages[1].parts, [{ type: "text", text: failure }]);
    assert.equal(directReplyKind(uiMessages[1], { videos: videoMap, images: {} }), "video");
    assert.equal(editRequiresResend(uiMessages, question.id, "chat", { videos: videoMap, images: {} }), true);
    for (const ordinary of [
      { ...reply, content: `Quoted: ${failure}` }, { ...reply, status: "success" as const },
      { ...reply, content: "Connection interrupted" },
    ]) {
      const mapped = mapStoredMessagesToUI([question, ordinary]);
      assert.equal(directReplyKind(mapped.uiMessages[1], { videos: mapped.videoMap, images: mapped.imageMap }), undefined);
      assert.equal(editRequiresResend(mapped.uiMessages, question.id, "chat", { videos: mapped.videoMap, images: mapped.imageMap }), false);
    }
  }
});

test("image-mode failures in both locales stay separate from retryable chat errors", () => {
  const question = { id: "question", role: "user" as const, clientMessageId: null, content: "Old request" };
  for (const failure of ["图片生成失败，请稍后重试。", "ImageGeneration failed. Please try again later.", "Image generation failed. Please try again later."]) {
    const reply = { id: "reply", role: "assistant" as const, clientMessageId: null, status: "error" as const, content: failure };
    for (const row of [reply, { ...reply, status: "success" as const }, { ...reply, content: failure + " Additional details." }]) {
      const { uiMessages, videoMap, imageMap } = mapStoredMessagesToUI([question, row]);
      const media = { videos: videoMap, images: imageMap };
      assert.equal(directReplyKind(uiMessages[1], media), row === reply ? "image" : undefined);
      assert.equal(canRegenerateInChat(uiMessages[1], "chat", media), row !== reply);
      assert.equal(editRequiresResend(uiMessages, question.id, "chat", media), row === reply);
    }
  }
});

test("image generation and message persistence send private references without embedded bytes", async (t) => {
  const calls = [];
  const asset = { assetId: "asset-id", relativePath: "private/image.png", url: "/api/media/asset-id", mediaType: "image/png" };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ asset, modelId: "model", data: JSON.parse(options.body) });
  });
  const files = [{ type: "file" as const, url: asset.url, mediaType: asset.mediaType }];
  const model = { providerId: "openrouter", modelId: "google/gemini-2.5-flash-image" } as const;
  await chatApi.generateImage("prompt", model, files, "chat");
  await persistConversationMessage({ chatId: "chat", role: "assistant", content: "saved", clientMessageId: "message" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { url: "/api/image", body: {
    prompt: "prompt", model, chatId: "chat", inputImages: [{ url: asset.url, mediaType: asset.mediaType }],
  } });
  assert.equal(calls[1].body.status, "success");
  assert.equal(JSON.stringify(calls).includes("base64"), false);
});

test("image generation keeps mask position and omits OpenAI options for other providers", async t => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "/api/image");
    bodies.push(JSON.parse(init.body));
    return Response.json({ asset: { assetId: "output" } });
  });
  const model = { providerId: "openai", modelId: "gpt-image-1" } as const;
  const inputImages = ["source", "mask", "style"].map(id => ({ url: "/api/media/" + id, mediaType: "image/png" }));
  const files = inputImages.map(image => ({ ...image, type: "file" as const }));
  const options = { aspectRatio: "2:3", outputFormat: "jpeg", quality: "medium", maskIndex: 1 } as const;
  const other = { ...model, providerId: "openrouter" } as const;
  await chatApi.generateImage("edit", model, files, "id", options);
  await chatApi.generateImage("draw", model, []);
  await chatApi.generateImage("edit", other, files, "id", options);
  assert.deepEqual(bodies, [
    { prompt: "edit", model, inputImages, chatId: "id", ...options },
    { prompt: "draw", model, inputImages: [] },
    { prompt: "edit", model: other, inputImages, chatId: "id" },
  ]);
});

test("direct messages accept normalized attachments after a lost response but reject different saved messages", async t => {
  const file = { url: "/api/media/asset", mediaType: "image/png" };
  const message = (text: string, attachment: typeof file) => encodePersistedUserMessage({ type: "user-message", text, files: [attachment] });
  const input = { chatId: "chat", clientMessageId: "client", role: "user" as const, content: message("Prompt", file), status: "success" as const };
  const normalized = { ...file, relativePath: "private/asset.png", assetId: "asset" };
  let saved: Record<string, string> = { ...input, content: message("Prompt", normalized) };
  const calls = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") throw new TypeError("No response");
    assert.equal(url, "/api/conversations/chat/messages/client");
    return Response.json({ data: saved });
  });
  await persistConversationMessage(input);
  for (const change of [{ clientMessageId: "other" }, { role: "assistant" }, { status: "error" },
    { content: message("Changed", normalized) }, { content: message("Prompt", { ...normalized, url: "/api/media/other" }) }]) {
    saved = { ...input, ...change };
    await assert.rejects(persistConversationMessage(input), /No response/);
  }
  assert.equal(calls.mock.callCount(), 12);
});

test("a direct write cannot acknowledge different content already saved under its ID", async t => {
  const input = { chatId: "chat", clientMessageId: "result", role: "assistant" as const, content: "Finished", status: "success" as const };
  const calls = t.mock.method(globalThis, "fetch", async () => Response.json({ data: { ...input, content: "Other result" } }, { status: 201 }));
  await assert.rejects(persistConversationMessage(input));
  assert.equal(calls.mock.callCount(), 1);
});

test("a malformed successful write response still requires a matching saved message", async t => {
  const input = { chatId: "chat", clientMessageId: "result", role: "assistant" as const, content: "Finished", status: "success" as const };
  const calls = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") return Response.json({ data: {} }, { status: 201 });
    assert.equal(url, "/api/conversations/chat/messages/result");
    return Response.json({ data: input });
  });
  await persistConversationMessage(input);
  assert.equal(calls.mock.callCount(), 2);
});

test("attachment upload rejects invalid files before HTTP and uses multipart for valid files", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.ok(options.body instanceof FormData);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("X-RiA-Workspace"), "original");
    assert.equal(headers.has("Content-Type"), false, "the browser must supply the multipart boundary");
    assert.equal(options.body.getAll("files").length, 1);
    return Response.json({ data: [{ url: "/api/media/asset-id", mediaType: "image/png", filename: "image.png" }] });
  });
  await assert.rejects(filesToUploadParts([new File(["text"], "note.txt", { type: "text/plain" })]));
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(await filesToUploadParts([new File(["bytes"], "image.png", { type: "image/png" })]), [{ type: "file", url: "/api/media/asset-id", mediaType: "image/png", filename: "image.png" }]);
});
