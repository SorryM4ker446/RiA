import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, utimes, symlink, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { testPng, testVideo } from "../helpers/model-provider";
const cleanup = createTestDatabase();
const { db } = await import("@/db");

const storage = await import("@/lib/media/storage");
const archive = await import("@/lib/backups/archive");
const files = await import("@/lib/backups/files");
const { restoreAccountBackup } = await import("@/lib/backups/restore");
const { getModelPreferences } = await import("@/lib/models/preferences");
const { defaultModelPreferences } = await import("@/lib/models/preferences-schema");
const { exclusiveDataOperation, protectDataOperation } = await import("@/lib/server/data-operations");
const { indexDocument } = await import("@/lib/documents/store");
const { saveChatMessage } = await import("@/lib/chat/store");
const { decodeMediaMessage, encodeMediaMessage } = await import("@/lib/media/message-codec");
const { encodePersistedUserMessage, decodePersistedUserMessage } = await import("@/lib/ai/ui-message");
import { textPdf, wordDocument } from "../helpers/document-fixtures";
const routes = { root: await import("@/app/api/backups/route"), item: await import("@/app/api/backups/[id]/route"), begin: await import("@/app/api/backups/import/route"), upload: await import("@/app/api/backups/import/[id]/route") };
let cookie;
const req = (path, method="GET", body=undefined, session=cookie, headers={}) => new NextRequest(`http://localhost${path}`, { method, headers: { cookie: session, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const context = id => ({ params: Promise.resolve({ id }) });
// The manifest is stored as UTF-8 JSON between a 44-byte header and its checksum.
const readManifest = (raw, length) => JSON.parse(raw.subarray(44, 44 + length).toString("utf8"));
const payload = async (response, code=200) => { assert.equal(response.status,code,await response.clone().text()); return response.json(); };
beforeEach(async (t: TestContext) => { t.mock.method(console,"error",()=>{}); globalThis.__riaRateLimitStore?.clear(); cookie = localAccessCookie();
 for (const file of await files.listBackupFiles()) await files.removeBackupFile(file.id, file.extension);
 await db.message.deleteMany({});
 await db.chat.deleteMany({});
 await db.memory.deleteMany({});
 await db.scheduledJob.deleteMany({});
 await db.knowledgeDocument.deleteMany({});
 await db.mediaAsset.deleteMany({});
 await db.modelRequest.deleteMany({});
 await db.workspacePreference.deleteMany({});
 await db.pluginPackage.deleteMany({});
 await db.extension.deleteMany({}); });
after(async()=>{await db.$disconnect();cleanup();});
async function seed() {
  const chat=await db.chat.create({data:{ title:"Backup source",tags:{create:{label:"保留"}}}});
  const input=await storage.createMediaAsset({ bytes:testPng,mediaType:"image/png",kind:"attachment"});
  const output=await storage.createMediaAsset({ bytes:testPng,mediaType:"image/png",kind:"generated-image",sourceChatId:chat.id,generation:{version:1,type:"image",modelId:"google/gemini-2.5-flash-image",prompt:"Saved",inputImages:[{assetId:input.id,mediaType:"image/png"}]}});
  await saveChatMessage({chatId:chat.id,role:"assistant",content:encodeMediaMessage({type:"image-result",modelId:"google/gemini-2.5-flash-image",text:"Saved image",assetId:output.id})});
  await db.memory.create({data:{ key:"preference",value:"保存中文",embedding:[1,0,0]}});
  await db.scheduledJob.create({data:{ kind:"prompt",title:"Reminder",prompt:"Do it.",enabled:true,cron:"0 9 * * *",timeZone:"UTC",nextRunAt:new Date(Date.now()+60_000)}});
  await indexDocument({filename:"backup.txt",format:"txt",byteSize:6,pages:[{pageNumber:null,text:"备份检索示例"}]});
  return {chat,input,output};
}

test("portable restore revokes terminal permission without transporting directory grants", async () => {
  const grant = await db.directoryGrant.create({ data: { label: "Synthetic", path: "fixture/terminal", realPath: "fixture/terminal" } });
  await seed();
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.equal(await db.directoryGrant.count({ where: { id: grant.id } }), 0, "no grant, and so no terminal permission, survives a restore");
});

test("restoring an editor never binds its imported capability to this machine's OpenRouter credential", async t => {
  const { seedTestModelPreferences, IMAGE_MODEL_REF } = await import("../helpers/model-library");
  const { credentialRevision } = await import("@/lib/models/catalog-snapshot");
  const editing = async () => (await getModelPreferences()).library.find(item => item.modelId === IMAGE_MODEL_REF.modelId)?.endpointImageInput;
  const previous = process.env.OPENROUTER_API_KEY;
  t.after(() => { process.env.OPENROUTER_API_KEY = previous; });
  process.env.OPENROUTER_API_KEY = "offline-backup";
  await seedTestModelPreferences(db);
  assert.equal(await editing(), true);
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const bytes = await readFile(await files.backupFile(backup.id));
  assert.equal(bytes.includes(credentialRevision("openrouter")!), false);
  process.env.OPENROUTER_API_KEY = "offline-destination";
  await seedTestModelPreferences(db);
  assert.equal(await editing(), true);
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.deepEqual((await getModelPreferences()).image.model, IMAGE_MODEL_REF);
  assert.equal(await editing(), null);
});

test("portable backup restores PDF and Word chat attachment bytes and message references without knowledge documents", async () => {
  const chat = await db.chat.create({ data: { title: "Document attachments" } });
  const bytes = [textPdf("Portable attachment support hours."), await wordDocument("备份还原后保留附件正文。")];
  const mimeTypes = ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
  const assets = [];
  for (let index = 0; index < bytes.length; index++) assets.push(await storage.createMediaAsset({ bytes: bytes[index], mediaType: mimeTypes[index], kind: "attachment", description: index ? "备份.docx" : "备份.pdf" }));
  await saveChatMessage({ chatId: chat.id, role: "user", content: encodePersistedUserMessage({ type: "user-message", text: "Analyze these documents", files: assets.map(asset => ({ url: `/api/media/${asset.id}`, mediaType: asset.mediaType, filename: asset.description })) }) });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.equal(await db.knowledgeDocument.count(), 0);
  const message = await db.message.findFirstOrThrow({ where: { role: "user" } });
  const restored = decodePersistedUserMessage(message.content).files;
  assert.equal(restored.length, 2);
  for (let index = 0; index < restored.length; index++) {
    assert.notEqual(restored[index].assetId, assets[index].id);
    const asset = await storage.getMediaAsset(restored[index].assetId);
    assert.deepEqual(await storage.readMediaAsset(asset), bytes[index]);
    assert.equal(await db.messageMedia.count({ where: { messageId: message.id, assetId: asset.id } }), 1);
  }
  const { materializeChatAttachments } = await import("@/lib/media/messages");
  const materialized = await materializeChatAttachments([{ id: message.id, role: "user", parts: restored.map(file => ({ type: "file", url: file.url, mediaType: file.mediaType })) }]);
  assert.ok(JSON.stringify(materialized).includes("备份还原后保留附件正文。"));
});

test("a picture made in chat keeps pointing at its own file after a restore, as do the pictures it was built on", async () => {
  const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const chat = await db.chat.create({ data: { title: "Pictures" } });
  const reference = await storage.createMediaAsset({ bytes: testPng, mediaType: "image/png", kind: "attachment" });
  const made = await storage.createMediaAsset({ bytes: Buffer.concat([testPng, Buffer.from("made")]), mediaType: "image/png", kind: "generated-image", sourceChatId: chat.id,
    generation: { version: 1, type: "image", modelId: "google/gemini-2.5-flash-image", prompt: "Night", inputImages: [{ assetId: reference.id, mediaType: "image/png" }], aspectRatio: "16:9" } });
  const input = { prompt: "Night", referenceImages: [reference.id], aspectRatio: "16:9" };
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Here it is.", tools: [{ toolName: "generateImage", toolCallId: "draw", state: "output-available", input,
    output: { mediaId: made.id, mediaType: "image/png", model: "google/gemini-2.5-flash-image", prompt: "Night", referenceImages: [reference.id], aspectRatio: "16:9", note: "shown" } }] }) });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const message = await db.message.findFirstOrThrow({ where: { role: "assistant" } });
  const call = decodePersistedAssistantToolMessage(message.content)!.tools[0] as { input: typeof input; output: { mediaId: string; referenceImages: string[] } };
  assert.notEqual(call.output.mediaId, made.id, "ids are new after a restore");
  const restoredMade = await storage.getMediaAsset(call.output.mediaId);
  assert.deepEqual(await storage.readMediaAsset(restoredMade), Buffer.concat([testPng, Buffer.from("made")]));
  assert.equal(await db.messageMedia.count({ where: { messageId: message.id, assetId: restoredMade.id } }), 1, "the answer still refers to its picture");
  const restoredReference = await storage.getMediaAsset(call.output.referenceImages[0]);
  assert.deepEqual(call.input.referenceImages, [restoredReference.id]);
  assert.deepEqual((restoredMade.generation as { inputImages: { assetId: string }[] }).inputImages.map(image => image.assetId), [restoredReference.id]);
});

test("portable restore retains machine-local extensions but disables them and invalidates old approvals", async () => {
  const id = randomUUID();
  const { encryptCredentials } = await import("@/lib/extensions/secrets");
  const originalKey = process.env.RIA_EXTENSION_KEY;
  process.env.RIA_EXTENSION_KEY = Buffer.alloc(32, 42).toString("base64");
  try {
    const { parsePlugin } = await import("@/lib/plugins/schema");
    const { installPlugin, setPluginState, activeSkillPackages } = await import("@/lib/plugins/store");
    const { pluginFixture } = await import("../helpers/plugin-fixture");
    const plugin = await installPlugin(parsePlugin(pluginFixture()));
    await setPluginState(plugin.id, { revision: plugin.revision, enabled: true });
    assert.match((await activeSkillPackages())[0].manifest.skills[0].instructions, /PLUGIN_SKILL_EVIDENCE/);
    const credentials = encryptCredentials(id, { Authorization: "Bearer synthetic-backup-token" });
    await db.extension.create({ data: { id, name: "Machine-local connection", kind: "http", config: { type: "http", url: "http://localhost/machine-only", method: "POST", description: "Test connection", inputSchema: { type: "object" } }, tools: [], credentials, enabled: true, revision: 1, testedRevision: 1 } });
    const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
    const raw = await readFile(await files.backupFile(backup.id));
    const manifest = readManifest(raw, raw.readUInt32BE(8));
    assert.equal("extensions" in manifest, false);
    assert.equal("pluginPackages" in manifest, false);
    assert.equal(raw.includes(Buffer.from("PLUGIN_SKILL_EVIDENCE")), false);
    assert.equal(raw.includes(Buffer.from("machine-only")), false);
    assert.equal(raw.includes(Buffer.from(credentials!)), false);
    await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
    const retained = await db.extension.findUniqueOrThrow({ where: { id } });
    assert.equal(retained.credentials, credentials);
    assert.equal(retained.enabled, false);
    assert.equal(retained.revision, 2);
    assert.equal(retained.testedRevision, null);
    const retainedPlugin = await db.pluginPackage.findUniqueOrThrow({ where: { id: plugin.id } });
    assert.equal(retainedPlugin.enabled, false); assert.equal(retainedPlugin.revision, 3);
    assert.deepEqual(await activeSkillPackages(), []);
  } finally {
    if (originalKey === undefined) delete process.env.RIA_EXTENSION_KEY;
    else process.env.RIA_EXTENSION_KEY = originalKey;
  }
});

const snapshot = (collections: string[]) => ({ templateId: "scoped-template", templateRevision: 1, name: "Scoped", description: "", instructions: "Help.", model: null, tools: ["searchKnowledge"], collections, usesMemory: true });

test("a template's largest topic list survives backup and restore", async () => {
  const { conversationCollections } = await import("@/lib/conversations/document-scope");
  const scope = Array.from({ length: 12 }, (_, index) => String(index).padEnd(40, "x"));
  await db.chat.create({ data: { title: "Scoped conversation", assistantConfig: snapshot(scope) } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.deepEqual(conversationCollections(await db.chat.findFirstOrThrow({ where: { title: "Scoped conversation" } })), scope);
});

test("topic names with separators and their documents survive backup and restore", async () => {
  const { conversationCollections } = await import("@/lib/conversations/document-scope");
  const { searchDocuments } = await import("@/lib/documents/retrieval");
  const scope = Array.from({ length: 12 }, (_, index) => `${index}|`.padEnd(40, "x"));
  await db.chat.create({ data: { title: "Escaped scopes", assistantConfig: snapshot(scope) } });
  await indexDocument({ filename: "scoped.txt", collection: scope[0], format: "txt", byteSize: 10, pages: [{ pageNumber: null, text: "scopebackupneedle" }] });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = conversationCollections(await db.chat.findFirstOrThrow({ where: { title: "Escaped scopes" } }));
  assert.deepEqual(restored, scope);
  assert.equal((await searchDocuments("scopebackupneedle", 4, restored)).length, 1);
});
test("backup preview reports models that restore would add or remove",async()=>{
  const current=defaultModelPreferences();
  current.library=[{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6",name:"Claude",description:"",modes:["chat"],supportsImageInput:false,endpointImageInput:null,supportsTools:true,contextLength:null,pricing:{},addedAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()}];
  current.chat={model:{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6"},fallback:null};
  current.rates={"openrouter:anthropic/claude-opus-4.6":{inputPerMillion:3,outputPerMillion:15,perRequest:null}};
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: current }, update: { settings: current } });
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup(false));
  const raw=await readFile(await files.backupFile(backup.id));
  const length=raw.readUInt32BE(8),manifest=readManifest(raw,length);
  const archived=structuredClone(manifest.preferences);
  archived.library=[];
  archived.chat={model:null,fallback:null};
  manifest.preferences=archived;
  const json=Buffer.from(JSON.stringify(manifest));
  const header=Buffer.from(raw.subarray(0,44));header.writeUInt32BE(json.length,8);createHash("sha256").update(json).digest().copy(header,12);
  await writeFile(await files.backupFile(backup.id),Buffer.concat([header,json,raw.subarray(44+length)]));
  const currentLibrary = new Map((await getModelPreferences()).library.map(item => [`${item.providerId}:${item.modelId}`, item]));
  const archivedLibrary = new Map(archived.library.map(item => [`${item.providerId}:${item.modelId}`, item]));
  assert.equal(currentLibrary.size, 1);
  assert.equal(archivedLibrary.size, 0);
  const preview = await archive.inspectAccountBackup(backup.id);
  assert.deepEqual(preview.models.restored, []);
  // The provider is part of the entry: two providers can offer the same model
  // id, so a preview that only named the id could not say which one it would
  // bring back or drop.
  assert.deepEqual(preview.models.removed, [{ providerId: "openrouter", modelId: "anthropic/claude-opus-4.6", name: "Claude" }]);
  assert.equal(preview.counts.assets, 0);
  const restored=await exclusiveDataOperation(()=>restoreAccountBackup(backup.id));
  assert.equal(restored.restored,true);
  assert.deepEqual((await getModelPreferences()).library,[]);
  assert.equal((await getModelPreferences()).chat.model,null);
});

test("an inherited queue pause survives preference writes but stays with the installation that owned the queue", async () => {
  const models = await import("@/app/api/models/route");
  const read = () => models.GET(req("/api/models")).then(response => payload(response));
  const legacy = { ...defaultModelPreferences(), version: 3, defaultMode: "video", video: { model: null, fallback: null } };
  await db.workspacePreference.create({ data: { id: "local", settings: legacy } });
  const first = await read();
  assert.equal(first.data.defaultMode, "chat");
  assert.equal(first.reviewInheritedQueue, true);
  assert.ok(!("reviewInheritedQueue" in first.data));
  await payload(await models.PUT(req("/api/models", "PUT", { ...first.data, backupMaxCount: 7 })));
  assert.equal((await read()).reviewInheritedQueue, true);
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.ok(!(await read()).reviewInheritedQueue);
  assert.equal((await getModelPreferences()).backupMaxCount, 7);
  assert.equal(await db.modelRequest.count(), 0);
});

test("older video archives and their next backup preserve playback bytes, inputs, selections and historical costs", async () => {
  const video = { providerId: "openrouter", modelId: "shared" } as const;
  const text = { providerId: "deepseek", modelId: "shared" } as const;
  const selections = { modelMode: "chat", selectedChatModel: text, selectedImageModel: null };
  const oldSelections = { ...selections, modelMode: "video", selectedVideoModel: video };
  const chat = await db.chat.create({ data: { title: "Saved video", modelPreferences: oldSelections } });
  const reference = await storage.createMediaAsset({ bytes: testPng, mediaType: "image/png", kind: "attachment" });
  const recipe = { version: 1 as const, type: "video" as const, modelId: video.modelId, prompt: "Saved scene",
    inputImages: [{ assetId: reference.id, mediaType: "image/png" as const }], aspectRatio: "9:16" as const, duration: 5, fps: 24 };
  const saved = await storage.createMediaAsset({ bytes: testVideo, mediaType: "video/mp4", kind: "generated-video",
    modelId: video.modelId, sourceChatId: chat.id, generation: recipe });
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: encodeMediaMessage({
    type: "video-result", modelId: video.modelId, assetId: saved.id, text: recipe.prompt,
  }) });
  const usage = { mode: "video", modelId: video.modelId, source: "media", durationMs: 120 };
  await db.modelRequest.createMany({ data: [
    { ...usage, requestId: "paid", status: "success", costUsd: 2.5, costSource: "provider" },
    { ...usage, requestId: "waiting", status: "pending", costSource: "unknown" },
  ] });

  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const path = await files.backupFile(backup.id), raw = await readFile(path), length = raw.readUInt32BE(8);
  const manifest = readManifest(raw, length);
  assert.deepEqual(manifest.chats[0].modelPreferences, selections, "new exports normalize even unopened conversations");
  assert.deepEqual((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).modelPreferences, oldSelections);
  // Rebuild the earlier manifest around the original media blocks.
  const entry = { description: "", supportsImageInput: false, supportsTools: false, contextLength: null,
    pricing: {}, addedAt: manifest.createdAt, lastSeenAt: manifest.createdAt };
  manifest.preferences = { ...manifest.preferences, version: 3, defaultMode: "video",
    video: { model: video, fallback: null }, chat: { model: text, fallback: null },
    library: [{ ...entry, ...video, name: "Generator", modes: ["video"] }, { ...entry, ...text, name: "Text", modes: ["chat"] }] };
  manifest.chats[0].modelPreferences = oldSelections;
  const json = Buffer.from(JSON.stringify(manifest)), header = Buffer.from(raw.subarray(0, 44));
  header.writeUInt32BE(json.length, 8);
  createHash("sha256").update(json).digest().copy(header, 12);
  const original = Buffer.concat([header, json, raw.subarray(44 + length)]);
  await writeFile(path, original);
  const preview = await archive.inspectAccountBackup(backup.id);
  assert.deepEqual(preview.models, { removed: [], restored: [{ ...text, name: "Text" }] });
  assert.equal(preview.counts.usage, 2);
  assert.equal(preview.counts.assets, 2);

  let previous = saved.id;
  for (const version of [3, 4]) {
    const source = version === 3 ? backup : await exclusiveDataOperation(() => archive.createAccountBackup(false));
    const bytes = await readFile(await files.backupFile(source.id));
    assert.equal(readManifest(bytes, bytes.readUInt32BE(8)).preferences.version, version);
    await exclusiveDataOperation(() => restoreAccountBackup(source.id));
    const preferences = await getModelPreferences();
    assert.equal(preferences.version, 4);
    assert.equal(preferences.defaultMode, "chat");
    assert.deepEqual(preferences.chat.model, text);
    assert.deepEqual(preferences.library.map(({ name }) => name), ["Text"]);
    const restored = await db.chat.findFirstOrThrow({ include: { messages: true } });
    assert.deepEqual(restored.modelPreferences, selections);
    const message = restored.messages[0];
    const result = decodeMediaMessage(message.content);
    assert.equal(result?.type, "video-result");
    assert.ok(result.assetId && result.assetId !== previous);
    previous = result.assetId;
    const output = await db.mediaAsset.findUniqueOrThrow({ where: { id: previous }, include: { inputs: true, references: true } });
    assert.equal(output.sourceChatId, restored.id);
    assert.deepEqual(output.references, [{ messageId: message.id, assetId: output.id }]);
    assert.deepEqual(await storage.readMediaAsset(output), testVideo);
    const input = await storage.getMediaAsset(output.inputs[0].inputAssetId);
    assert.notEqual(input.id, reference.id);
    assert.deepEqual(await storage.readMediaAsset(input), testPng);
    assert.deepEqual(output.generation, { ...recipe, inputImages: [{ assetId: input.id, mediaType: "image/png" }] });
    assert.deepEqual(await db.modelRequest.findMany({ orderBy: { requestId: "asc" },
      select: { mode: true, status: true, costUsd: true, costSource: true, errorCode: true } }), [
      { mode: "video", status: "success", costUsd: 2.5, costSource: "provider", errorCode: null },
      { mode: "video", status: "interrupted", costUsd: null, costSource: "unknown", errorCode: "PROCESS_INTERRUPTED" },
    ]);
  }
  assert.deepEqual(await readFile(path), original, "the original archive is unchanged");
});

test("archives written before model references were provider-qualified still import",async()=>{
  const current=defaultModelPreferences();
  current.library=[{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6",name:"Claude",description:"",modes:["chat","embedding"],supportsImageInput:false,endpointImageInput:null,supportsTools:true,contextLength:null,pricing:{},addedAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()}];
  current.chat={model:{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6"},fallback:null};
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: current }, update: { settings: current } });
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup(false));
  const path=await files.backupFile(backup.id),raw=await readFile(path);
  const length=raw.readUInt32BE(8),manifest=readManifest(raw,length);
  const currentPreferences=manifest.preferences;
  // Version 2: the library era. Bare ids, a separate `embeddingModelId`, and
  // rates keyed by model id alone.
  const version2={version:2,defaultMode:currentPreferences.defaultMode,
    chat:{modelId:"anthropic/claude-opus-4.6",fallbackId:null},image:{modelId:null,fallbackId:null},video:{modelId:null,fallbackId:null},
    embeddingModelId:"anthropic/claude-opus-4.6",legacyCandidates:currentPreferences.legacyCandidates,library:currentPreferences.library,
    rates:{"anthropic/claude-opus-4.6":{inputPerMillion:3,outputPerMillion:15,perRequest:null}},
    backupRetentionDays:currentPreferences.backupRetentionDays,backupMaxCount:currentPreferences.backupMaxCount};
  // Version 1: before the library existed at all. Ids become migration
  // candidates rather than active selections.
  const version1={version:1,defaultMode:"chat",
    chat:{modelId:"anthropic/claude-opus-4.6",fallbackId:null},image:{modelId:"google/gemini-2.5-flash-image",fallbackId:null},video:{modelId:"google/veo-3.1-fast",fallbackId:null},
    rates:{},backupRetentionDays:30,backupMaxCount:10};
  for (const preferences of [version2, version1]) {
    const current2=defaultModelPreferences();
    await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: current2 }, update: { settings: current2 } });
    const fresh=await exclusiveDataOperation(()=>archive.createAccountBackup(false));
    const path=await files.backupFile(fresh.id),raw=await readFile(path);
    const length=raw.readUInt32BE(8),manifest=readManifest(raw,length);
    const next=structuredClone(manifest);next.preferences=preferences;
    const json=Buffer.from(JSON.stringify(next)),header=Buffer.from(raw.subarray(0,44));
    header.writeUInt32BE(json.length,8);createHash("sha256").update(json).digest().copy(header,12);
    await writeFile(path,Buffer.concat([header,json,raw.subarray(44+length)]));
    // An archive of any supported era is readable, and the diff is keyed
    // by provider and model rather than by model id alone.
    assert.deepEqual((await archive.inspectAccountBackup(fresh.id)).models.removed,[]);
    assert.equal((await exclusiveDataOperation(()=>restoreAccountBackup(fresh.id))).restored,true);
    const settings=await getModelPreferences();
    assert.deepEqual(settings.rates["openrouter:anthropic/claude-opus-4.6"],preferences.version===2?{inputPerMillion:3,outputPerMillion:15,perRequest:null}:undefined);
    assert.deepEqual(settings.embedding,preferences.version===2?{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6"}:null);
  }
});

test("account backups restore business rows, media dependencies and search without carrying credentials",async()=>{
  const original=await seed();
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  const raw=await readFile(await files.backupFile(backup.id));
  assert.equal(raw.subarray(0,8).toString(),"RIAB0001");
  for(const secret of ["passwordHash","tokenHash","relativePath","local_access"]) assert.equal(raw.includes(Buffer.from(secret)),false);
  await db.chat.update({where:{id:original.chat.id},data:{title:"Changed"}});
  const result=await exclusiveDataOperation(()=>restoreAccountBackup(backup.id));
  assert.ok(result.safetyBackupId);
  const restored=await db.chat.findFirst({where:{},include:{messages:true,tags:true}});
  assert.equal(restored.title,"Backup source"); assert.notEqual(restored.id,original.chat.id); assert.equal(restored.tags[0].label,"保留");
  const output=await db.mediaAsset.findFirst({where:{ kind:"generated-image"},include:{inputs:true,references:true}});
  assert.equal(output.sourceChatId,restored.id); assert.equal(output.references.length,1); assert.equal(output.inputs.length,1);
  assert.ok(restored.messages[0].content.includes(output.id)); assert.equal(restored.messages[0].content.includes(original.output.id),false);
  assert.deepEqual(await storage.readMediaAsset(output),testPng);
  assert.equal((await db.scheduledJob.findFirst({where:{}})).enabled,false);
  assert.equal(await db.documentChunkSearch.count({where:{chunk:{document:{}}}})>0,true);
  await db.$disconnect(); assert.equal((await archive.inspectAccountBackup(backup.id)).counts.assets,2);
});

test("new archives carry the RiA identifiers and archives exported before the rename keep importing and restoring",async()=>{
  await seed();
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  const handle=await files.openBackup(backup.id);
  let manifest;
  try { ({ manifest } = await archive.readBackupManifest(handle)); } finally { await handle.close(); }
  assert.equal(manifest.format,"ria-account-backup");
  assert.equal(manifest.version,2);
  const raw=await readFile(await files.backupFile(backup.id));
  // The old per-account columns were never part of the archive, which is what
  // lets the same file be read back into the workspace schema unchanged.
  assert.equal(raw.includes(Buffer.from("userId")),false);

  // Archives exported before the rename carry the legacy magic and format with
  // the same row shapes. Rewriting only those two identifiers reproduces one,
  // and it must still inspect, import and restore.
  const length=raw.readUInt32BE(8), assets=raw.subarray(44+length);
  const legacyJson=Buffer.from(JSON.stringify({ ...JSON.parse(raw.subarray(44,44+length).toString("utf8")), format:"private-ai-account-backup" }));
  const header=Buffer.alloc(44); header.write("PAIB0001"); header.writeUInt32BE(legacyJson.length,8); createHash("sha256").update(legacyJson).digest().copy(header,12);
  const legacyId=randomUUID(); await writeFile(await files.backupFile(legacyId,"paib"),Buffer.concat([header,legacyJson,assets]));
  assert.equal((await archive.inspectAccountBackup(legacyId)).counts.chats,1);

  const result=await exclusiveDataOperation(()=>restoreAccountBackup(legacyId));
  assert.equal(result.restored,true);
  assert.equal(await db.chat.count(),1);
  assert.equal((await db.scheduledJob.findFirst({where:{}})).title,"Reminder");
  assert.equal(await db.knowledgeDocument.count(),1);
  assert.equal(await db.mediaAsset.count({where:{}}),2,"media after the legacy manifest is read at its original offsets");
});

test("backups are written as .riab while archives saved as .paib are still listed, downloaded, exported, pruned and deleted",async()=>{
  await seed();
  const current=await exclusiveDataOperation(()=>archive.createAccountBackup(false));
  assert.equal(existsSync(await files.backupFile(current.id,"riab")),true);
  assert.equal(existsSync(await files.backupFile(current.id,"paib")),false);
  // A backup saved before the rename: the same archive bytes under the legacy extension.
  const legacyId=randomUUID(); await writeFile(await files.backupFile(legacyId,"paib"),await readFile(await files.backupFile(current.id)));
  const listed=(await payload(await routes.root.GET(req("/api/backups")))).data;
  assert.deepEqual(listed.filter(file=>[current.id,legacyId].includes(file.id)).map(file=>file.extension).sort(),["paib","riab"]);
  assert.equal((await payload(await routes.item.GET(req(`/api/backups/${legacyId}`),context(legacyId)))).data.counts.chats,1);
  const download=await routes.item.GET(req(`/api/backups/${legacyId}?download=1`),context(legacyId));
  assert.equal(download.status,200); assert.equal(download.headers.get("content-disposition"),`attachment; filename="${legacyId}.paib"`);
  assert.equal(Buffer.from(await download.arrayBuffer()).subarray(0,8).toString(),"RIAB0001");
  const fresh=await routes.item.GET(req(`/api/backups/${current.id}?download=1`),context(current.id));
  assert.equal(fresh.headers.get("content-disposition"),`attachment; filename="${current.id}.riab"`); await fresh.arrayBuffer();
  const { exportBackupCopy }=await import("@/lib/backups/exports");
  const destination=join(dirname(await files.backupDirectory()),`${randomUUID()}-export.paib`);
  assert.equal((await exportBackupCopy(legacyId,destination)).byteSize,(await readFile(await files.backupFile(legacyId,"paib"))).length);
  // Later tests count export records from an empty table.
  await db.backupExport.deleteMany({}); await rm(destination,{force:true});
  // Retention counts both kinds as complete archives: the older legacy one expires.
  await utimes(await files.backupFile(legacyId,"paib"),new Date(0),new Date(0));
  assert.equal((await archive.pruneAccountBackups()).removed,1);
  assert.equal(existsSync(await files.backupFile(legacyId,"paib")),false);
  assert.equal(existsSync(await files.backupFile(current.id)),true,"the newest complete archive is kept");
  const another=randomUUID(); await writeFile(await files.backupFile(another,"paib"),await readFile(await files.backupFile(current.id)));
  assert.equal((await routes.item.DELETE(req(`/api/backups/${another}`,"DELETE"),context(another))).status,200);
  assert.equal(existsSync(await files.backupFile(another,"paib")),false);
});

test("an archive with an unknown magic or format is refused",async()=>{
  await seed();
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  const raw=await readFile(await files.backupFile(backup.id));
  const length=raw.readUInt32BE(8), json=raw.subarray(44,44+length), assets=raw.subarray(44+length);
  const write=async(magic,manifestJson)=>{ const header=Buffer.alloc(44); header.write(magic); header.writeUInt32BE(manifestJson.length,8); createHash("sha256").update(manifestJson).digest().copy(header,12); const id=randomUUID(); await writeFile(await files.backupFile(id),Buffer.concat([header,manifestJson,assets])); return id; };
  await assert.rejects(archive.inspectAccountBackup(await write("XXXX0001",json)),{code:"VALIDATION_ERROR"});
  await assert.rejects(archive.inspectAccountBackup(await write("RIAB0001",Buffer.from(JSON.stringify({ ...JSON.parse(json.toString("utf8")), format:"other-backup" })))),{code:"VALIDATION_ERROR"});
});

test("restore remaps structured references without rewriting user-authored text that resembles IDs or media URLs",async()=>{
  const original=await seed();
  const value={type:"user-message",text:original.chat.id,files:[{url:`/api/media/${original.input.id}`,mediaType:"image/png",filename:`/api/media/${original.input.id}`}]};
  await saveChatMessage({chatId:original.chat.id,role:"user",content:`__USER_MESSAGE__:${JSON.stringify(value)}`});
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());await exclusiveDataOperation(()=>restoreAccountBackup(backup.id));
  const message=await db.message.findFirst({where:{chat:{},role:"user"}}),restored=JSON.parse(message.content.slice("__USER_MESSAGE__:".length));
  assert.equal(restored.text,original.chat.id);assert.equal(restored.files[0].filename,value.files[0].filename);assert.notEqual(restored.files[0].url,value.files[0].url);
});
test("backup import uses bounded ordered chunks and can restore into a different account",async()=>{
  await seed(); const backup=await exclusiveDataOperation(()=>archive.createAccountBackup()); const bytes=await readFile(await files.backupFile(backup.id)); cookie=localAccessCookie();
  const {data}=await payload(await routes.begin.POST(req("/api/backups/import","POST",{bytes:bytes.length})),201);
  // Many small ordered chunks, however large the seeded archive is, within the chunk rate limit.
  const chunk=Math.ceil(bytes.length/60);
  for(let offset=0;offset<bytes.length;offset+=chunk) {
    const body=bytes.subarray(offset,offset+chunk);
    const response=await routes.upload.PUT(new NextRequest(`http://localhost/api/backups/import/${data.id}?offset=${offset}`,{method:"PUT",headers:{cookie,"content-type":"application/octet-stream"},body}),context(data.id));
    await payload(response);
  }
  await payload(await routes.upload.POST(req(`/api/backups/import/${data.id}`,"POST"),context(data.id)),201);
  await payload(await routes.item.POST(req(`/api/backups/${data.id}`,"POST",{confirm:true}),context(data.id)));
  assert.equal(await db.mediaAsset.count({where:{}}),2);
});
test("corrupt, incomplete and unconfirmed backups never replace live data",async()=>{
  const original=await seed(); const backup=await exclusiveDataOperation(()=>archive.createAccountBackup()); const file=await files.backupFile(backup.id); const bytes=await readFile(file);
  assert.equal((await routes.item.POST(req(`/api/backups/${backup.id}`,"POST",{confirm:false}),context(backup.id))).status,400);
  bytes[45]^=1; await writeFile(file,bytes);
  assert.equal((await routes.item.POST(req(`/api/backups/${backup.id}`,"POST",{confirm:true}),context(backup.id))).status,400);
  assert.equal((await db.chat.findUnique({where:{id:original.chat.id}})).title,"Backup source");
  const {data}=await payload(await routes.begin.POST(req("/api/backups/import","POST",{bytes:100})),201);
  assert.equal((await routes.upload.POST(req(`/api/backups/import/${data.id}`,"POST"),context(data.id))).status,409);
  await payload(await routes.upload.DELETE(req(`/api/backups/import/${data.id}`,"DELETE"),context(data.id)));
});

test("a backup links unopened historical video URLs to their own library assets, including the safety backup", async () => {
  const video = await storage.createMediaAsset({ bytes: testVideo, mediaType: "video/mp4", kind: "generated-video" });
  const content = encodeMediaMessage({ type: "video-result", videoUrl: `/api/media/${video.id}`, modelId: "old", text: "Scene" });
  const chat = await db.chat.create({ data: { title: "Historical", messages: { create: [
    { role: "assistant", content }, { role: "assistant", content },
  ] } }, include: { messages: true } });
  await db.messageMedia.create({ data: { assetId: video.id, messageId: chat.messages[0].id } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  assert.equal(await db.message.count({ where: { content } }), 2, "export leaves the original messages intact");
  assert.equal(await db.messageMedia.count(), 1);
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.mediaAsset.findFirstOrThrow({ include: { references: true } });
  assert.notEqual(restored.id, video.id);
  assert.deepEqual(await storage.readMediaAsset(restored), testVideo);
  assert.equal(restored.references.length, 2);
  const messages = await db.message.findMany();
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.equal(decodeMediaMessage(message.content)?.assetId, restored.id);
    assert.ok(!message.content.includes(video.id));
    assert.ok(restored.references.some(ref => ref.messageId === message.id));
  }
});

test("portable backups refuse unresolved legacy videos instead of silently omitting their files",async()=>{
  const chat=await db.chat.create({data:{ title:"Legacy video",messages:{create:{role:"assistant",content:'__VIDEO_RESULT__:{"type":"video-result","modelId":"old/model","text":"Legacy","videoUrl":"/generated-videos/old.mp4"}'}}}});
  await assert.rejects(exclusiveDataOperation(()=>archive.createAccountBackup()),/尚未迁移的旧视频/);
  assert.ok(await db.chat.findUnique({where:{id:chat.id}}));assert.equal((await files.listBackupFiles()).length,0);
});
test("backup boundaries reject expiry, origins, oversize chunks and invalid offsets",async()=>{
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  assert.equal((await routes.root.POST(req("/api/backups","POST",undefined,""))).status,401);
  assert.equal((await routes.root.POST(req("/api/backups","POST",undefined,cookie,{origin:"https://outside.invalid"}))).status,403);
  assert.equal((await routes.item.GET(req(`/api/backups/${backup.id}`,"GET",undefined,""),context(backup.id))).status,401);
  const {data}=await payload(await routes.begin.POST(req("/api/backups/import","POST",{bytes:50})),201);
  const overflow=new NextRequest(`http://localhost/api/backups/import/${data.id}?offset=0`,{method:"PUT",headers:{cookie,"content-type":"application/octet-stream"},body:Buffer.alloc(51)});
  assert.equal((await routes.upload.PUT(overflow,context(data.id))).status,413);
  const listed=await payload(await routes.root.GET(req("/api/backups")));
  assert.equal(listed.data.some(file=>file.id===backup.id),true);
  assert.equal((await routes.root.GET(req("/api/backups","GET",undefined,""))).status,401);
});
test("backup maintenance retains the newest complete backup and ignores unrecognized or linked files",async()=>{
  const old=await exclusiveDataOperation(()=>archive.createAccountBackup(false)); const newest=await exclusiveDataOperation(()=>archive.createAccountBackup(false));
  await utimes(await files.backupFile(old.id),new Date(0),new Date(0));
  const directory=await files.backupDirectory(); await writeFile(join(directory,"keep.txt"),"untouched");
  assert.equal((await archive.pruneAccountBackups()).removed,1);
  assert.equal((await files.listBackupFiles()).some(file=>file.id===newest.id),true);
  assert.equal(await readFile(join(directory,"keep.txt"),"utf8"),"untouched");
  const victim=join(dirname(directory),"outside"); await mkdir(victim); const link=join(directory,`${randomUUID()}.riab`);
  await symlink(victim,link,"junction"); assert.equal((await files.listBackupFiles()).some(file=>link.endsWith(`${file.id}.riab`)),false);
});

test("a database failure rolls back restored rows and keeps original files plus a safety backup",async()=>{
  const original=await seed();const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  await db.chat.update({where:{id:original.chat.id},data:{title:"Live changes"}});
  await db.$executeRawUnsafe("CREATE TRIGGER reject_restore_memory BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'Synthetic restore failure'); END");
  try {
    await assert.rejects(exclusiveDataOperation(()=>restoreAccountBackup(backup.id)));
    assert.equal((await db.chat.findUnique({where:{id:original.chat.id}})).title,"Live changes");
    assert.deepEqual(await storage.readMediaAsset(await db.mediaAsset.findUnique({where:{id:original.output.id}})),testPng);
    assert.equal((await files.listBackupFiles()).filter(file=>file.extension === "riab").length,2);
    assert.equal(await db.memory.count({where:{}}),1);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_restore_memory"); }
});

test("checksummed but inconsistent backup relationships and media bytes are rejected before restoring",async()=>{
  const original=await seed();const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());const path=await files.backupFile(backup.id),raw=await readFile(path);
  const length=raw.readUInt32BE(8),manifest=readManifest(raw,length);
  const change=async transform=>{
    const next=structuredClone(manifest);transform(next);const json=Buffer.from(JSON.stringify(next));const header=Buffer.from(raw.subarray(0,44));header.writeUInt32BE(json.length,8);createHash("sha256").update(json).digest().copy(header,12);await writeFile(path,Buffer.concat([header,json,raw.subarray(44+length)]));
    assert.equal((await routes.item.POST(req(`/api/backups/${backup.id}`,"POST",{confirm:true}),context(backup.id))).status,400);
    assert.ok(await db.chat.findUnique({where:{id:original.chat.id}}));
  };
  await change(next=>next.chats[0].tags.push(next.chats[0].tags[0]));
  await change(next=>{next.preferences.library=[];next.preferences.chat={model:{providerId:"openrouter",modelId:"removed/model"},fallback:null};});
  await change(next=>next.assets[0].relativePath="../outside.png");
  await change(next=>{const input=next.assets.find(asset=>asset.id===original.input.id);input.inputs=[{assetId:input.id,inputAssetId:original.output.id}];input.generation={version:1,type:"image",modelId:"google/gemini-2.5-flash-image",prompt:"Cycle",inputImages:[{assetId:original.output.id,mediaType:"image/png"}]};});
  raw[raw.length-1]^=1;await writeFile(path,raw);
  assert.equal((await routes.item.POST(req(`/api/backups/${backup.id}`,"POST",{confirm:true}),context(backup.id))).status,400);
  assert.equal((await files.listBackupFiles()).filter(file=>file.extension === "riab").length,1);
});

test("portable restore keeps public reasoning and tool order without trusting imported provider items", async () => {
  const { ASSISTANT_TOOL_MESSAGE_PREFIX, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
  const { withSteps } = await import("@/lib/chat/context");
  const { readThinking } = await import("@/lib/chat/thinking");
  const origin = { providerId: "openai", modelId: "gpt-test", protocol: "openai-responses-v1", responseId: randomUUID() };
  const replay = { origin, openai: { itemId: "rs_import", reasoningEncryptedContent: "private-cipher" } };
  const output = { steps: [{ textPhases: ["tool data"], replay: "extension result" }] };
  const item = { toolName: "searchKnowledge", toolCallId: "lookup", state: "output-available", input: {}, output };
  const thinking = { kind: "summary", durationMs: 2400, marks: [{ at: 5, tools: ["searchKnowledge"] }] };
  const payload = {
    type: "assistant-tool-message", text: "Progress.Answer.", reasoning: "FirstSecond", thinking,
    steps: [
      { calls: ["lookup"], reasoning: "First", text: "Progress.", order: [9, "reasoning", "call"],
        reasoningParts: [{ text: "First", replay }], toolReasoning: [{ id: "lookup", replay }],
        textPhases: [{ start: 0, end: 9, phase: "commentary", origin }] },
      { calls: [], reasoning: "Second", text: "Answer.", reasoningParts: [{ text: "Second", replay }],
        phases: [{ start: 0, end: 7, phase: "final_answer", signature: "private-signature" }] },
    ],
  };
  const messages = [[item], [null, item]].map(tools => ({ role: "assistant" as const,
    content: ASSISTANT_TOOL_MESSAGE_PREFIX + JSON.stringify({ ...payload, tools }),
  }));
  await db.chat.create({ data: { title: "Imported reasoning", messages: { create: messages } } });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const bytes = await readFile(await files.backupFile(backup.id));
  assert.ok(bytes.includes("private-cipher"), "the source archive carries the original native records");
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.message.findMany({ where: { role: "assistant" } });
  assert.equal(restored.length, 2);
  for (const row of restored) {
    assert.doesNotMatch(row.content, /private-cipher|rs_import|openai-responses-v1|private-signature|responseId/);
    const saved = decodePersistedAssistantToolMessage(row.content)!;
    assert.deepEqual(saved.steps?.map(step => step.phases), [
      [{ phase: "commentary", start: 0, end: 9 }], [{ phase: "final_answer", start: 0, end: 7 }],
    ]);
    assert.ok(saved.steps?.every(step => !step.textPhases));
    assert.deepEqual(saved.tools[0].output, output);
    assert.deepEqual(saved.thinking, thinking);
    const [display] = mapStoredMessagesToUI([row]).uiMessages;
    assert.deepEqual(readThinking(display)?.segments, [
      { text: "First", tools: ["searchKnowledge"] }, { text: "Second", tools: [] },
    ]);
    const steps = withSteps(display, saved.steps);
    assert.deepEqual(steps.parts.map(part => "text" in part ? part.text : part.type),
      ["step-start", "Progress.", "First", "tool-searchKnowledge", "step-start", "Second", "Answer."]);
    assert.doesNotMatch(JSON.stringify(steps), /riaReasoning|reasoningEncryptedContent/);
  }
});

test("restored pending messages cannot replay approvals and cleanup cannot undo a completed backup",async()=>{
  const chat=await db.chat.create({data:{ title:"Approval history",messages:{create:{role:"assistant",status:"pending",content:'__ASSISTANT_TOOL_MESSAGE__:{"tools":[{"state":"approval-requested","approval":{"id":"old-approval"}}]}'}}}});
  const backup=await exclusiveDataOperation(()=>archive.createAccountBackup());
  await exclusiveDataOperation(()=>restoreAccountBackup(backup.id));
  const message=await db.message.findFirst({where:{chat:{}}});assert.equal(message.status,"error");assert.match(message.content,/output-denied/);assert.equal(message.content.includes("old-approval"),false);assert.equal(await db.chat.findUnique({where:{id:chat.id}}),null);
  await db.workspacePreference.upsert({where:{id:"local"},create:{id:"local",settings:{invalid:true}},update:{settings:{invalid:true}}});
  assert.equal((await archive.pruneAccountBackupsSafely()).failed,1);
});
test("restore refuses active writes and streams and releases its gate after failures",async()=>{
  let release; const pending=new Promise(resolve=>{release=resolve;});
  const route=protectDataOperation(async()=>{await pending;return Response.json({ok:true});});
  const inFlight=route(req("/api/test"));
  try { await assert.rejects(exclusiveDataOperation(async()=>{}),/仍有请求/); } finally {release();await inFlight;}
  const streaming=protectDataOperation(async()=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode("data: sample\n\n"));controller.close();}}),{headers:{"Content-Type":"text/event-stream"}}));
  const response=await streaming(req("/api/test")); await assert.rejects(exclusiveDataOperation(async()=>{}),/仍有请求/); await response.text();
  await assert.rejects(exclusiveDataOperation(async()=>{throw new Error("Expected");}),/Expected/); await exclusiveDataOperation(async()=>{});
});
test("an export is written where the user said and recorded as a copy they own", async () => {
  const { createAccountBackup } = await import("@/lib/backups/archive");
  const { exportBackupCopy, listBackupExports } = await import("@/lib/backups/exports");
  const { mkdtempSync, existsSync, readFileSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");

  const destination = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-export-")));
  try {
    const backup = await createAccountBackup(false);
    const target = path.join(destination, `${backup.id}.riab`);
    const exported = await exportBackupCopy(backup.id, target);

    assert.equal(exported.backupId, backup.id);
    assert.equal(exported.path, target);
    assert.ok(existsSync(target), "the copy is where the user asked for it");
    assert.ok(exported.byteSize > 0);
    assert.equal(readFileSync(target).length, exported.byteSize);
    assert.equal((await listBackupExports()).length, 1);

    // The record is for showing, not for acting on: the application never
    // resolves the path again, so a destination it could reach is one it could
    // get wrong.
    await assert.rejects(() => exportBackupCopy(backup.id, ""));
    await assert.rejects(() => exportBackupCopy("not-a-uuid", target));
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});
