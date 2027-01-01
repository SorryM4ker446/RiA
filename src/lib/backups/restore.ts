import { discardStagedImport } from "@/lib/backups/imports";
import { resetDocumentIndexing } from "@/lib/documents/auto-index";
import { recordWorkspaceVersion } from "@/lib/server/workspace-version";
import { clearDocumentVectorIndex } from "@/lib/documents/vector-index";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { pruneTerminalLogs } from "@/lib/terminal/logs";
import { activeTerminalSessionIds, forgetTerminalSessions } from "@/lib/terminal/live-sessions";
import { t } from "@/lib/locale";
import { stageMediaFile } from "@/lib/media/storage";
import { ASSISTANT_TOOL_MESSAGE_PREFIX } from "@/lib/ai/ui-message";
import { documentDownload, documentExportUrl } from "@/lib/document-processor/schema";
import { openBackup } from "@/lib/backups/files";
import { createAccountBackup, parsePortableMessage, pruneAccountBackupsSafely, readBackupAsset, readBackupManifest, verifyBackupBlock } from "@/lib/backups/archive";
import { unpackDocumentContent } from "@/lib/backups/documents";
import { hasDocumentContent } from "@/lib/backups/schema";
import { hashDocumentContent } from "@/lib/documents/chunks";
import { documentEmbeddingText, documentSearchText, documentTerms } from "@/lib/documents/lexical";
import { decodeDocumentVector } from "@/lib/documents/vectors";
import { entryVector } from "@/lib/knowledge/entry-embedding";
import { INHERITED_QUEUE_REVIEW_ID, OPENROUTER_IMAGE_INPUT_ID, PREFERENCE_ROW_ID, portablePreferences, withModelSettingsLock } from "@/lib/models/preferences";
import { upgradeModelPreferences } from "@/lib/models/preferences-schema";
import { isDefaultAssistantId } from "@/lib/assistants/schema";
import { defaultApprovalRule } from "@/lib/approvals/preferences";
import { resultConversations } from "@/lib/backups/legacy-topics";
import { announceConversationsChanged } from "@/lib/conversations/events";
import { detachTaskConversations } from "@/lib/scheduler/history";

// Saved excerpts point to a question or to the reply carrying an applied
// update. Tool call IDs, quoted text and older state formats stay intact.
function restoreSummaryState(stored: string | null | undefined, mapped: (id: string) => string) {
  if (!stored) return stored;
  let state: unknown;
  try { state = JSON.parse(stored); } catch { return stored; }
  if (!state || typeof state !== "object" || !("userHistory" in state) || !Array.isArray(state.userHistory)) return stored;
  for (const item of state.userHistory) {
    if (typeof item?.messageId === "string") item.messageId = mapped(item.messageId);
  }
  return JSON.stringify(state);
}

export async function restoreAccountBackup(id: string, signal?: AbortSignal) {
  const archive = await openBackup(id);
  try {
    const { manifest, offset: start } = await readBackupManifest(archive);
    const ids = new Map<string, string>();
    const rows = [...manifest.assistantTemplates, ...manifest.chats, ...manifest.memories, ...manifest.tasks, ...manifest.documents, ...manifest.documents.flatMap(document => "chunks" in document ? document.chunks : []), ...manifest.usage];
    for (const row of rows) ids.set(row.id, randomUUID());
    // History and its summary boundary use (createdAt, id). Keep the ID
    // ordering for messages with the same timestamp, regardless of archive order.
    for (const chat of manifest.chats) {
      const previous = chat.messages.map(message => message.id).sort();
      const replacements = previous.map(() => randomUUID()).sort();
      previous.forEach((id, index) => ids.set(id, replacements[index]));
    }
    // The default templates keep their ids: the templates are replaced as a
    // whole, so they cannot collide, and the id is what marks them as defaults.
    for (const template of manifest.assistantTemplates) if (isDefaultAssistantId(template.id)) ids.set(template.id, template.id);
    const templateIds = new Map(manifest.assistantTemplates.map(template => [template.id, ids.get(template.id)!]));
    const staged: Awaited<ReturnType<typeof stageMediaFile>>[] = [];
    let offset = start;
    // Validate every file before changing business rows. New immutable files do
    // not replace existing paths, so a rollback leaves the live data usable.
    for (const asset of manifest.assets) {
      signal?.throwIfAborted();
      const file = await stageMediaFile({ bytes: await readBackupAsset(archive, asset, offset), kind: asset.kind, mediaType: asset.mediaType });
      ids.set(asset.id, file.id); staged.push(file); offset += asset.byteSize;
    }
    // Each document's block is checked before anything is replaced; it is unpacked one at a time later.
    const documentOffsets: number[] = [];
    const legacyVersions = new Map<string, { archived: string; restored: string }>();
    for (const document of manifest.documents) {
      if (!hasDocumentContent(document)) {
        legacyVersions.set(document.id, { archived: document.contentHash, restored: hashDocumentContent(JSON.stringify(document.pages)) });
        documentOffsets.push(-1);
        continue;
      }
      signal?.throwIfAborted();
      await verifyBackupBlock(archive, document.content, offset);
      documentOffsets.push(offset); offset += document.content.byteSize;
    }
    const mapped = (id: string) => ids.get(id) ?? id;
    // Migrate citations of the archived revision only. Older citations must
    // still warn that the document has changed.
    const documentVersion = (id: string, hash: string) => {
      const version = legacyVersions.get(id);
      return version?.archived === hash ? version.restored : hash;
    };
    const documentLinks = (text: string) => text.replace(/(?<![a-zA-Z0-9:/])\/knowledge\/documents\/([a-zA-Z0-9_-]+)(?:\?version=([a-f0-9]{64}))?(?:#([a-zA-Z0-9_-]+))?/g,
      (_link, documentId: string, version: string | undefined, chunkId: string | undefined) => `/knowledge/documents/${mapped(documentId)}${version ? `?version=${documentVersion(documentId, version)}` : ""}${chunkId ? `#${mapped(chunkId)}` : ""}`);
    function transform(value: unknown, field = ""): unknown {
      if (typeof value === "string") {
        if (field === "snippet") return value;
        // A picture made in chat names its file (mediaId) and the pictures it was built on (referenceImages).
        if (["id", "assistantTemplateId", "templateId", "assetId", "inputAssetId", "chatId", "sourceChatId", "messageId", "documentId", "chunkId", "anchorChunkId", "mediaId", "referenceImages"].includes(field)) return mapped(value);
        if (["url", "videoUrl"].includes(field)) return documentLinks(value.replace(/^\/api\/media\/([a-f0-9-]{36})$/, (_match, id) => `/api/media/${mapped(id)}`));
        return documentLinks(value);
      }
      if (Array.isArray(value)) return value.map(child => transform(child, field));
      if (value && typeof value === "object") {
        const documentId = "documentId" in value && typeof value.documentId === "string" ? value.documentId : null;
        return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "relativePath" && key !== "approval").map(([key, child]) => [
          key, documentId && key === "contentHash" && typeof child === "string" ? documentVersion(documentId, child) : transform(child, key),
        ]));
      }
      return value;
    }
    function content(text: string) {
      let message: ReturnType<typeof parsePortableMessage> = null;
      try {
        message = parsePortableMessage(text, "archive");
        if (!message) return documentLinks(text);
        const { prefix, payload } = message;
        if (prefix === ASSISTANT_TOOL_MESSAGE_PREFIX && Array.isArray(payload?.tools)) {
          for (const tool of payload.tools) {
            if (!tool || typeof tool !== "object") continue;
            if (!["output-available", "output-error", "output-denied"].includes(tool.state)) {
              tool.state = "output-denied"; tool.errorText = t("lib.backups.approvalNotReplayed");
            }
            if (tool.toolName !== "convertDocument") continue;
            // A failed conversion still records the source that was requested.
            if (typeof tool.input?.attachmentId === "string") tool.input.attachmentId = mapped(tool.input.attachmentId);
            if (tool.state !== "output-available") continue;
            // Validate the archived link before remapping its output. Only a
            // download the original message could display may be rebuilt.
            const file = documentDownload(tool.output);
            if (file?.attachmentId) {
              const attachmentId = mapped(file.attachmentId);
              tool.output.attachmentId = attachmentId;
              tool.output.downloadUrl = documentExportUrl({ attachmentId }, file.format, file.targetLocale);
            } else if (file?.documentId && file.contentHash) {
              // transform below remaps the structured source and revision.
              const source = { documentId: mapped(file.documentId), contentHash: documentVersion(file.documentId, file.contentHash) };
              tool.output.downloadUrl = documentExportUrl(source, file.format, file.targetLocale);
            }
          }
        }
        return prefix + JSON.stringify(transform(payload));
      } catch {
        // A damaged historical link must not restore rejected replay data.
        return message ? message.prefix + JSON.stringify(message.payload) : text;
      }
    }
    const restoredPreferences = portablePreferences(upgradeModelPreferences(manifest.preferences));
    // An archive from while knowledge topics existed: each finished result
    // comes back as a conversation of its own.
    const results = resultConversations(manifest.topics, manifest.artifacts, await defaultApprovalRule(), documentLinks);
    const { safety, paused } = await withModelSettingsLock(async () => {
      signal?.throwIfAborted();
      const safety = await createAccountBackup(false);
      // A restore replaces the whole workspace while nothing else may change it, and a large
      // knowledge base takes minutes to write back, so it is given that long.
      const paused = await db.$transaction(async tx => {
      // A restore replaces the workspace: conversations go first so their
      // messages, tags and asset references cascade away with them.
      signal?.throwIfAborted();
      await detachTaskConversations(tx);
      await tx.chat.deleteMany({});
      await tx.assistantTemplate.deleteMany({});
      await tx.assistantTemplate.createMany({ data: manifest.assistantTemplates.map(template => ({ ...template, id: mapped(template.id) })) });
      await tx.workspaceReview.deleteMany({});
      await tx.workspaceEvent.deleteMany({});
      await tx.mediaAsset.deleteMany({});
      await tx.memory.deleteMany({});
      await tx.memoryDocument.deleteMany({});
      if (manifest.memoryDocument) await tx.memoryDocument.create({ data: manifest.memoryDocument });
      await tx.knowledgeDocument.deleteMany({});
      await tx.modelRequest.deleteMany({});
      // `summaryUpToMessageId` names a message in this very chat, and every
      // message gets a new id on the way in. Left alone it would be a pointer
      // to a row that no longer exists: the coverage note would offer an id the
      // reader could never find, and the next summary would treat the restored
      // one as covering nothing.
      // A conversation's link to a topic and its topic scope are from an older archive and are dropped.
      const chats = manifest.chats.map(({ messages, tags: _tags, topicId: _topicId, documentScope: _scope, ...chat }) => {
        const validSummary = chat.summary && chat.summaryRevision != null && chat.summaryRevision === (chat.historyRevision ?? 0)
          && (!chat.summaryUpToMessageId ? Boolean(chat.summaryState) : messages.some(message => message.id === chat.summaryUpToMessageId));
        // A backup from before titles recorded who wrote them: kept as they are, never renamed by a model.
        return { ...chat, titleSource: chat.titleSource ?? "named", assistantConfig: chat.assistantConfig ? { ...chat.assistantConfig, templateId: templateIds.get(chat.assistantConfig.templateId) ?? chat.assistantConfig.templateId } : Prisma.DbNull, modelPreferences: chat.modelPreferences ?? Prisma.DbNull, id: mapped(chat.id), historyRevision: chat.historyRevision ?? 0,
          summary: validSummary ? chat.summary : null, summaryRevision: validSummary ? chat.summaryRevision : null,
          summaryModelId: validSummary ? chat.summaryModelId : null,
          summaryState: validSummary ? restoreSummaryState(chat.summaryState, mapped) : null,
          summaryUpToMessageId: validSummary && chat.summaryUpToMessageId ? mapped(chat.summaryUpToMessageId) : null,
        };
      });
      for (let i = 0; i < chats.length; i += 250) await tx.chat.createMany({ data: chats.slice(i, i + 250) });
      if (results.length) {
        await tx.chat.createMany({ data: results.map(result => result.chat) });
        await tx.message.createMany({ data: results.flatMap(result => result.messages) });
      }
      const tags = manifest.chats.flatMap(chat => chat.tags.map(tag => ({ ...tag, chatId: mapped(tag.chatId) })));
      for (let i = 0; i < tags.length; i += 500) await tx.chatTag.createMany({ data: tags.slice(i, i + 500) });
      const messages = manifest.chats.flatMap(chat => chat.messages.map(message => ({ ...message, id: mapped(message.id), chatId: mapped(message.chatId), clientMessageId: null, content: content(message.content), status: message.status === "pending" ? "error" as const : message.status })));
      for (let i = 0; i < messages.length; i += 250) await tx.message.createMany({ data: messages.slice(i, i + 250) });
      const assets = manifest.assets.map((asset, index) => ({ ...staged[index], contentHash: /^[a-f0-9]{64}$/.test(asset.sha256) ? asset.sha256 : null, modelId: asset.modelId, modelProvider: asset.modelProvider ?? null, description: asset.description, generation: asset.generation ? JSON.parse(JSON.stringify(transform(asset.generation))) as Prisma.InputJsonValue : Prisma.DbNull, sourceChatId: asset.sourceChatId ? mapped(asset.sourceChatId) : null, createdAt: asset.createdAt, lastUsedAt: asset.lastUsedAt }));
      for (let i = 0; i < assets.length; i += 250) await tx.mediaAsset.createMany({ data: assets.slice(i, i + 250) });
      const references = manifest.assets.flatMap(asset => asset.references.map(ref => ({ messageId: mapped(ref.messageId), assetId: mapped(ref.assetId) })));
      for (let i = 0; i < references.length; i += 500) await tx.messageMedia.createMany({ data: references.slice(i, i + 500) });
      const inputs = manifest.assets.flatMap(asset => asset.inputs.map(ref => ({ assetId: mapped(ref.assetId), inputAssetId: mapped(ref.inputAssetId) })));
      for (let i = 0; i < inputs.length; i += 500) await tx.mediaGenerationInput.createMany({ data: inputs.slice(i, i + 500) });
      for (let i = 0; i < manifest.memories.length; i += 250) {
        await tx.memory.createMany({ data: manifest.memories.slice(i, i + 250).map(memory => {
          const embedding = entryVector(memory.embedding);
          return {
            ...memory, id: mapped(memory.id), embedding: embedding ?? Prisma.DbNull,
            embeddingModelId: embedding ? memory.embeddingModelId ?? null : null,
            embeddingModelProvider: embedding ? memory.embeddingModelProvider ?? null : null,
            source: memory.source ?? "manual", confirmed: memory.confirmed ?? true, lastUsedAt: memory.lastUsedAt ?? null,
          };
        }) });
      }
      // To-dos from an older archive are not brought back: the workspace no longer has them.
      for (const [index, document] of manifest.documents.entries()) {
        signal?.throwIfAborted();
        const documentId = mapped(document.id);
        const context = { filename: document.filename, collection: document.collection ?? null };
        let chunks: Array<{ id: string; chunkKey: string; ordinal: number; pageNumber?: number | null; text: string; heading?: string | null; tokenCount: number; vector: { providerId: string; modelId: string; contextHash: string; bytes: Uint8Array } | null }>;
        if (hasDocumentContent(document)) {
          const content = await unpackDocumentContent(await readBackupAsset(archive, document.content, documentOffsets[index]), document, signal);
          const { content: _content, chunkCount: _count, ...fields } = document;
          await tx.knowledgeDocument.create({ data: { ...fields, collection: context.collection, id: documentId, pages: content.pages } });
          chunks = content.chunks.map(({ vector, ...chunk }) => ({ ...chunk, vector: vector ? { ...vector, bytes: content.vectors.subarray(vector.offset, vector.offset + vector.length) } : null }));
        } else {
          // An archive from before format 2: no vectors, and its keyword terms are rebuilt from the text.
          const { chunks: archived, ...fields } = document;
          await tx.knowledgeDocument.create({ data: { ...fields, collection: context.collection, id: documentId,
            contentHash: documentVersion(document.id, document.contentHash), characterCount: fields.pages.reduce((sum, page) => sum + page.text.length, 0) } });
          chunks = archived.map(({ terms: _terms, documentId: _document, ...chunk }) => ({ ...chunk, id: mapped(chunk.id), vector: null }));
        }
        const rows = chunks.map(({ vector, ...chunk }) => {
          // A vector comes back only when it still describes its chunk as written now.
          const current = vector && decodeDocumentVector(vector.bytes) && vector.contextHash === hashDocumentContent(documentEmbeddingText(chunk, context));
          return { ...chunk, documentId, ...(current ? { vector: Buffer.from(vector.bytes), embeddingModelProvider: vector.providerId, embeddingModelId: vector.modelId, embeddingContextHash: vector.contextHash } : {}) };
        });
        for (let i = 0; i < rows.length; i += 250) await tx.documentChunk.createMany({ data: rows.slice(i, i + 250) });
        const search = chunks.map(chunk => ({ chunkId: chunk.id, terms: documentSearchText(documentTerms(documentEmbeddingText(chunk, context)).terms) }));
        for (let i = 0; i < search.length; i += 500) await tx.documentChunkSearch.createMany({ data: search.slice(i, i + 500) });
      }
      for (let i = 0; i < manifest.usage.length; i += 250) await tx.modelRequest.createMany({ data: manifest.usage.slice(i, i + 250).map(row => ({ ...row, ...(row.status === "pending" ? { status: "interrupted", errorCode: "PROCESS_INTERRUPTED", costUsd: null, costSource: "unknown" } : {}), id: mapped(row.id) })) });
      for (let i = 0; i < manifest.events.length; i += 250) await tx.workspaceEvent.createMany({ data: manifest.events.slice(i, i + 250).map(event => ({ ...event, entityId: mapped(event.entityId) })) });
      const coverage = manifest.activityCoverage ?? { recordingStartedAt: new Date().toISOString(), completeSince: new Date().toISOString() };
      await tx.workspaceActivityState.upsert({ where: { id: "local" }, create: { id: "local", ...coverage }, update: coverage });
      for (let i = 0; i < manifest.reviews.length; i += 250) await tx.workspaceReview.createMany({ data: manifest.reviews.slice(i, i + 250).map(review => ({
        ...review, chatId: review.chatId ? mapped(review.chatId) : null,
        modelStatus: review.modelStatus === "pending" ? "interrupted" : review.modelStatus,
        modelError: review.modelStatus === "pending" ? "INTERRUPTED" : review.modelError,
        facts: { ...review.facts, sources: review.facts.sources.map(event => ({ ...event, entityId: mapped(event.entityId) })) },
      })) });
      await recordWorkspaceVersion(tx, safety.id);
      await tx.workspacePreference.deleteMany({ where: { id: { in: [INHERITED_QUEUE_REVIEW_ID, OPENROUTER_IMAGE_INPUT_ID] } } });
      await tx.workspacePreference.upsert({ where: { id: PREFERENCE_ROW_ID }, create: { id: PREFERENCE_ROW_ID, settings: restoredPreferences as Prisma.InputJsonValue }, update: { settings: restoredPreferences as Prisma.InputJsonValue } });
      /*
       * Schedules and the folders the user granted are permissions on a
       * machine, not workspace content, and a restore is a moment where the
       * user is least likely to be watching. Both are therefore switched off
       * by a restore, and the counts are reported so the interface can say what
       * was paused rather than leaving the user to find out later that nothing
       * ran.
       *
       * They are switched off here, in the same transaction as the rows they
       * would outlive, rather than after it. A restore that committed and then
       * failed to pause left a replaced workspace that could still run things
       * the interface had never reported pausing, and reported the whole
       * restore as a failure.
       */
      const pausedSchedules = await tx.scheduledJob.updateMany({ where: { enabled: true }, data: { enabled: false } });
      // Withdrawn grants are not kept as history; records an earlier version kept go too.
      const revokedGrants = await tx.directoryGrant.deleteMany({ where: { revokedAt: null } });
      await tx.directoryGrant.deleteMany({});
      // Machine-local extensions are not imported. Restoring a workspace must
      // not leave its previous external capabilities active for restored chats.
      await tx.extension.updateMany({ data: { enabled: false, revision: { increment: 1 }, testedRevision: null, testId: null } });
      await tx.pluginPackage.updateMany({ data: { enabled: false, revision: { increment: 1 } } });
      signal?.throwIfAborted();
      return { pausedSchedules: pausedSchedules.count, revokedDirectoryGrants: revokedGrants.count };
      }, { timeout: 30 * 60_000 });
      return { safety, paused };
    });
    forgetTerminalSessions();
    resetDocumentIndexing();
    clearDocumentVectorIndex();
    const discarded = await discardStagedImport().then(() => true, () => {
      console.error("backup.restore.staging.cleanup.failed");
      return false;
    });
    const cleanup = await pruneAccountBackupsSafely(safety.id);
    // Restored runs replace the previous ones; their terminal logs go with them.
    await pruneTerminalLogs(activeTerminalSessionIds()).catch(() => console.error("terminal.log.prune.failed"));
    announceConversationsChanged();
    return {
      safetyBackupId: safety.id,
      restored: true,
      cleanupFailed: !discarded || !!cleanup.failed,
      pausedSchedules: paused.pausedSchedules,
      revokedDirectoryGrants: paused.revokedDirectoryGrants
    };
  } finally { await archive.close().catch(() => console.error("backup.restore.close.failed")); }
}
