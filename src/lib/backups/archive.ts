import { randomUUID, createHash } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { db } from "@/db";
import { displayStep } from "@/lib/ai/message-steps";
import { Prisma } from "@prisma/client";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { getModelPreferences, portablePreferences, readPreferences } from "@/lib/models/preferences";
import { upgradeModelPreferences } from "@/lib/models/preferences-schema";
import { openMediaAsset } from "@/lib/media/storage";
import { assetIdFromUrl, decodeMediaMessage, encodeMediaMessage } from "@/lib/media/message-codec";
import { BACKUP_FORMAT, BACKUP_LIMITS, backupManifestSchema, hasDocumentContent, type BackupManifest } from "@/lib/backups/schema";
import { contentDigest, matchesDocumentIndex, packDocumentContent } from "@/lib/backups/documents";
import { DOCUMENT_LIMITS } from "@/lib/documents/types";
import { isFinishedResult } from "@/lib/backups/legacy-topics";
import { backupFile, isArchiveExtension, listBackupFiles, openBackup, removeBackupFile } from "@/lib/backups/files";

// New archives start with the RiA magic; archives written before the rename
// start with the legacy one and are read the same way.
const MAGIC = Buffer.from("RIAB0001");
const LEGACY_MAGIC = Buffer.from("PAIB0001");
const invalid = () => new ApiError({ code: "VALIDATION_ERROR", message: t("lib.backups.invalidArchive") });
async function readExact(handle: FileHandle, length: number, position: number) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) { const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset); if (!bytesRead) throw invalid(); offset += bytesRead; }
  return buffer;
}
export async function readBackupManifest(handle: FileHandle) {
  const header = await readExact(handle, 44, 0);
  const magic = header.subarray(0, 8);
  if (!magic.equals(MAGIC) && !magic.equals(LEGACY_MAGIC)) throw invalid();
  const length = header.readUInt32BE(8);
  if (length < 2 || length > BACKUP_LIMITS.manifest) throw invalid();
  let manifest: BackupManifest;
  try {
    const json = await readExact(handle, length, 44);
    if (!createHash("sha256").update(json).digest().equals(header.subarray(12, 44))) throw invalid();
    manifest = backupManifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)));
  }
  catch { throw invalid(); }
  // Legacy documents carry their index in the manifest. Old page hashes
  // used a different representation, but known chunkers can be verified.
  for (const document of manifest.documents) {
    if (!hasDocumentContent(document) && !matchesDocumentIndex(document.indexVersion, document)) throw invalid();
  }
  const end = 44 + length + manifest.assets.reduce((sum, asset) => sum + asset.byteSize, 0)
    + manifest.documents.reduce((sum, document) => sum + (hasDocumentContent(document) ? document.content.byteSize : 0), 0);
  if (end > BACKUP_LIMITS.bytes || (await handle.stat()).size !== end) throw invalid();
  return { manifest, offset: 44 + length };
}
export async function readBackupAsset(handle: FileHandle, asset: { byteSize: number; sha256: string }, offset: number) {
  const bytes = await readExact(handle, asset.byteSize, offset);
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw invalid();
  return bytes;
}
/** Checks a block's SHA-256 without holding it in memory, to refuse a damaged archive before anything is replaced. */
export async function verifyBackupBlock(handle: FileHandle, block: { byteSize: number; sha256: string }, offset: number) {
  const buffer = Buffer.alloc(1024 * 1024), hash = createHash("sha256");
  for (let done = 0; done < block.byteSize;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, block.byteSize - done), offset + done);
    if (!bytesRead) throw invalid();
    hash.update(buffer.subarray(0, bytesRead)); done += bytesRead;
  }
  if (hash.digest("hex") !== block.sha256) throw invalid();
}
async function copyAndHash(source: FileHandle, target?: FileHandle) {
  const buffer = Buffer.alloc(256 * 1024);
  const hash = createHash("sha256"); let position = 0;
  for (;;) { const { bytesRead } = await source.read(buffer, 0, buffer.length, position); if (!bytesRead) break; const bytes = buffer.subarray(0, bytesRead); hash.update(bytes); if (target) await target.writeFile(bytes); position += bytesRead; }
  return hash.digest("hex");
}
/** Runs and turn counters stay on this device. Strip their links from the
 * message envelope on export and when opening archives from older builds.
 * An extension's own output may legitimately use the same field names. */
export function parsePortableMessage(content: string, source: "local" | "archive" = "local") {
  const match = /^__(USER_MESSAGE|ASSISTANT_TOOL_MESSAGE|IMAGE_RESULT|VIDEO_RESULT)__:/.exec(content);
  if (!match) return null;
  const [prefix, kind] = match;
  const payload = JSON.parse(content.slice(prefix.length));
  if (kind === "ASSISTANT_TOOL_MESSAGE" && payload && typeof payload === "object") {
    delete payload.runId;
    delete payload.runIds;
    delete payload.usageId;
    // Imported text and its ordering are historical evidence. An archive
    // cannot attest which provider issued signed items or earlier phases.
    if (source === "archive" && Array.isArray(payload.steps)) for (const step of payload.steps) {
      if (!step || typeof step !== "object") continue;
      const phases = displayStep.safeParse(step).data?.phases;
      if (phases) step.phases = phases;
      else delete step.phases;
      delete step.toolReasoning;
      delete step.textPhases;
      const visible = [];
      if (Array.isArray(step.reasoningParts)) for (const part of step.reasoningParts) {
        if (typeof part?.text === "string") visible.push({ text: part.text });
      }
      if (visible.length && visible.length === step.reasoningParts.length) step.reasoningParts = visible;
      else delete step.reasoningParts;
    }
  }
  return { prefix, payload };
}

function portableContent(content: string) {
  try {
    const message = parsePortableMessage(content);
    if (!message) return content;
    return message.prefix + JSON.stringify(message.payload, (key, value) => key === "relativePath" || key === "approval" ? undefined : value);
  } catch { return content; }
}

// Capture all relational links together. File I/O and compression never occupy
// the SQLite transaction. Each later block must still match this revision.
async function readManifestRows(db: Prisma.TransactionClient) {
  const counts = await Promise.all([db.chat.count(), db.message.count(), db.memory.count(), db.mediaAsset.count(), db.assistantTemplate.count()]);
  const [documentsCount, eventCount, reviewCount] = await Promise.all([db.knowledgeDocument.count(), db.workspaceEvent.count(), db.workspaceReview.count()]);
  const [volume] = await db.$queryRaw<{ bytes: number | bigint }[]>(Prisma.sql`SELECT
    (SELECT coalesce(sum(length(CAST(content AS BLOB))),0) FROM messages) +
    (SELECT coalesce(sum(length(CAST(title AS BLOB))+coalesce(length(CAST(assistantConfig AS BLOB)),0)+coalesce(length(CAST(modelPreferences AS BLOB)),0)),0) FROM chats) +
    (SELECT coalesce(sum(length(CAST(config AS BLOB))),0) FROM assistant_templates) +
    (SELECT coalesce(sum(length(CAST(key AS BLOB))+length(CAST(value AS BLOB))+coalesce(length(CAST(embedding AS BLOB)),0)),0) FROM memories) +
    (SELECT coalesce(sum(coalesce(length(CAST(description AS BLOB)),0)+coalesce(length(CAST(generation AS BLOB)),0)),0) FROM media_assets) +
    (SELECT coalesce(sum(length(CAST(label AS BLOB))),0) FROM workspace_events) +
    (SELECT coalesce(sum(length(CAST(facts AS BLOB))+coalesce(length(CAST(modelText AS BLOB)),0)),0) FROM workspace_reviews) AS bytes`);
  if (counts.some(count => count > BACKUP_LIMITS.rows) || counts[4] > 50 || documentsCount > DOCUMENT_LIMITS.documentsPerUser || eventCount > 10_000 || reviewCount > 1000 || Number(volume.bytes) > BACKUP_LIMITS.manifest) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.backups.workspaceTooLarge") });
  const memoryDocument = await db.memoryDocument.findUnique({ where: { id: "local" } });
  const [chats, memories, documents, assets, preferences, usage, events, activityState, reviews, assistantTemplates] = await Promise.all([
    db.chat.findMany({ omit: { titleAttempts: true }, include: {
      tags: true, messages: true, scheduledJobs: { select: { usesMemory: true }, take: 1 },
    } }),
    db.memory.findMany(),
    // Described here; pages, chunks and vectors go into a block per document below. The vector
    // revision only tells the search index what to reload and is not workspace content.
    db.knowledgeDocument.findMany({ omit: { pages: true }, include: { _count: { select: { chunks: true } } }, orderBy: { id: "asc" } }),
    db.mediaAsset.findMany({ where: { deletedAt: null }, include: { references: true, inputs: true } }),
    readPreferences(db).then(portablePreferences), db.modelRequest.findMany({ omit: { usageId: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 5000 }),
    db.workspaceEvent.findMany({ orderBy: [{ occurredAt: "asc" }, { id: "asc" }] }),
    db.workspaceActivityState.findUnique({ where: { id: "local" } }),
    db.workspaceReview.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
    db.assistantTemplate.findMany(),
  ]);
  // Tasks stay on this machine. Restored conversations need their effective switch.
  const portableChats = chats.map(({ scheduledJobs: [task], ...chat }) =>
    task ? { ...chat, ephemeral: !task.usesMemory } : chat);
  return { chats: portableChats, memories, documents, assets, preferences, usage, events, activityState, reviews, assistantTemplates, memoryDocument };
}

export async function createAccountBackup(prune = true) {
  const { chats, memories, documents, assets, preferences, usage, events, activityState, reviews, assistantTemplates, memoryDocument } =
    await db.$transaction(readManifestRows, { timeout: 30_000 });
  // An unopened conversation can still name a stored video by its library
  // URL. Normalize only the snapshot, with the links captured in this read.
  const videos = new Map(assets.filter(asset => asset.mediaType.startsWith("video/")).map(asset =>
    [asset.id, { asset, linked: new Set(asset.references.map(ref => ref.messageId)) }]));
  for (const chat of chats) for (const message of chat.messages) {
    const media = decodeMediaMessage(message.content);
    if (media?.type !== "video-result" || media.assetId) continue;
    const id = media.videoUrl && assetIdFromUrl(media.videoUrl);
    const stored = id && videos.get(id);
    if (!stored) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.legacyVideos") });
    const { asset: video, linked } = stored;
    message.content = encodeMediaMessage({ type: media.type, text: media.text, assetId: video.id,
      mediaType: video.mediaType, modelId: video.modelId ?? media.modelId });
    if (!linked.has(message.id)) video.references.push({ messageId: message.id, assetId: video.id });
  }
  if (assets.reduce((sum, asset) => sum + asset.byteSize, 0) > BACKUP_LIMITS.bytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.backups.overSizeLimit") });
  const media = [];
  for (const asset of assets) {
    const file = await openMediaAsset(asset);
    try {
      // The file's hash travels as sha256 below; a restore keeps it as the asset's content hash.
      const { relativePath: _path, deletedAt: _deleted, contentHash: _hash, ...fields } = asset;
      const sha256 = await copyAndHash(file);
      if (_hash && _hash !== sha256) throw invalid();
      media.push({ ...fields, sha256 });
    } finally { await file.close(); }
  }
  const activityCoverage = activityState ? { recordingStartedAt: activityState.recordingStartedAt, completeSince: activityState.completeSince } : null;
  const id = randomUUID(), temporary = await backupFile(id, "partial");
  // Each document's block is packed once, kept on disk beside the archive until the archive is
  // assembled, and removed whatever happens: the manifest needs every block's size and hash first.
  const blocks: Array<{ path: string; byteSize: number; sha256: string }> = [];
  let createdAt = "", bytes = 0;
  try {
    for (const document of documents) {
      const bytes = await packDocumentContent(document);
      const path = `${temporary}.document-${blocks.length}`;
      const handle = await open(path, "wx", 0o600);
      blocks.push({ path, byteSize: bytes.byteLength, sha256: contentDigest(bytes) });
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    }
    const archivedDocuments = documents.map(({ _count, vectorRevision: _revision, ...document }, index) => ({ ...document, chunkCount: _count.chunks, content: { byteSize: blocks[index].byteSize, sha256: blocks[index].sha256 } }));
    const manifest = backupManifestSchema.parse(JSON.parse(JSON.stringify({ format: BACKUP_FORMAT, version: 2, createdAt: new Date().toISOString(), chats: chats.map(({ workspaceGrantId: _workspace, modelPreferences, ...chat }) => ({ ...chat, ...(modelPreferences ? { modelPreferences } : {}), messages: chat.messages.map(message => ({ ...message, content: portableContent(message.content) })) })), memories, tasks: [], documents: archivedDocuments, assets: media, preferences, usage, events, activityCoverage, reviews, assistantTemplates, memoryDocument })));
    // The schema fills in the fields only older archives hold; a new archive leaves them out.
    const { topics: _topics, artifacts: _results, ...written } = manifest;
    const json = Buffer.from(JSON.stringify(written));
    const total = 44 + json.length + assets.reduce((sum, asset) => sum + asset.byteSize, 0) + blocks.reduce((sum, block) => sum + block.byteSize, 0);
    if (json.length > BACKUP_LIMITS.manifest || total > BACKUP_LIMITS.bytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.backups.contentTooLarge") });
    const target = await open(temporary, "wx", 0o600);
    try {
      const header = Buffer.alloc(44); MAGIC.copy(header); header.writeUInt32BE(json.length, 8); createHash("sha256").update(json).digest().copy(header, 12);
      await target.writeFile(header); await target.writeFile(json);
      for (let i = 0; i < assets.length; i++) {
        const source = await openMediaAsset(assets[i]);
        try { if (await copyAndHash(source, target) !== manifest.assets[i].sha256) throw invalid(); }
        finally { await source.close(); }
      }
      for (const block of blocks) {
        const source = await open(block.path, "r");
        try { if (await copyAndHash(source, target) !== block.sha256) throw invalid(); }
        finally { await source.close(); }
      }
      await target.sync();
    } finally { await target.close(); }
    await rename(temporary, await backupFile(id));
    createdAt = manifest.createdAt; bytes = total;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  } finally {
    for (const block of blocks) await rm(block.path, { force: true }).catch(() => {});
  }
  const cleanup = prune ? await pruneAccountBackupsSafely(id) : undefined;
  return { id, createdAt, bytes, cleanupFailed: !!cleanup?.failed };
}
export async function pruneAccountBackupsSafely(preserveId?: string) {
  // Cleanup cannot turn an already committed backup or restore into a failure.
  try { return await pruneAccountBackups(preserveId); }
  catch { console.error("backup.cleanup.failed"); return { removed: 0, failed: 1 }; }
}
export async function pruneAccountBackups(preserveId?: string) {
  const preferences = await getModelPreferences();
  const files = await listBackupFiles();
  const complete = files.filter(file => isArchiveExtension(file.extension));
  let removed = 0, failed = 0;
  for (const file of files) {
    const age = Date.now() - Date.parse(file.createdAt);
    const expired = !isArchiveExtension(file.extension) ? age > BACKUP_LIMITS.stagingAgeMs : file.id !== complete[0]?.id && (age > preferences.backupRetentionDays * 86_400_000 || complete.indexOf(file) >= preferences.backupMaxCount);
    if (!expired || file.id === preserveId) continue;
    try { await removeBackupFile(file.id, file.extension); removed++; } catch { failed++; }
  }
  return { removed, failed };
}
export async function inspectAccountBackup(id: string) {
  const file = await openBackup(id);
  try {
    const { manifest } = await readBackupManifest(file);
    const current = await getModelPreferences();
    const archived = upgradeModelPreferences(manifest.preferences);
    const currentLibrary = new Map(current.library.map(item => [`${item.providerId}:${item.modelId}`, item]));
    const archivedLibrary = new Map(archived.library.map(item => [`${item.providerId}:${item.modelId}`, item]));
    // The provider is part of the entry: two entries can share a model id and
    // still be different models with different credentials and pricing, and the
    // restore preview has to say which one it would bring back.
    const modelSummary = (item: { providerId: string; modelId: string; name: string }) => ({ providerId: item.providerId, modelId: item.modelId, name: item.name });
    const models = {
      restored: [...archivedLibrary].filter(([key]) => !currentLibrary.has(key)).map(([, item]) => modelSummary(item)),
      removed: [...currentLibrary].filter(([key]) => !archivedLibrary.has(key)).map(([, item]) => modelSummary(item)),
    };
    return { id, createdAt: manifest.createdAt, bytes: (await file.stat()).size, counts: { results: manifest.artifacts.filter(isFinishedResult).length, assistantTemplates: manifest.assistantTemplates.length, chats: manifest.chats.length, messages: manifest.chats.reduce((sum, chat) => sum + chat.messages.length, 0), tasks: manifest.tasks.length, memories: manifest.memories.length, documents: manifest.documents.length, assets: manifest.assets.length, usage: manifest.usage.length }, models };
  } finally { await file.close(); }
}
