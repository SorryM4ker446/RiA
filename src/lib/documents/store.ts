import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { Prisma } from "@prisma/client";
import { t } from "@/lib/locale";
import { buildDocumentChunks, DOCUMENT_INDEX_VERSION, hashDocumentContent } from "@/lib/documents/chunks";
import { DOCUMENT_LIMITS, documentPagesSchema, type DocumentEditRestriction, type DocumentPage } from "@/lib/documents/types";
import { documentEmbeddingText, documentSearchText, documentTerms } from "@/lib/documents/lexical";
import { ApiError } from "@/lib/server/api-error";
import { recordWorkspaceEvent } from "@/lib/activity/events";
import type { DocumentRevision } from "./upload";

export const documentSummarySelect = {
  id: true, filename: true, collection: true, format: true, byteSize: true, characterCount: true,
  contentHash: true, indexVersion: true, indexedAt: true, createdAt: true, updatedAt: true,
  _count: { select: { chunks: true } },
} as const;

type DocumentInput = { filename: string; collection?: string | null; format: string; byteSize: number; pages: DocumentPage[] };
const editAuthority = {
  folderFiles: { select: { id: true }, take: 1 },
  ocr: { select: { status: true, contentHash: true } },
} as const;

function editRestriction(document: { contentHash: string; folderFiles: readonly unknown[]; ocr: { status: string; contentHash: string } | null }): DocumentEditRestriction | null {
  if (document.folderFiles.length) return "folder";
  if (document.ocr?.contentHash === document.contentHash && document.ocr.status !== "done") return "ocr";
  return null;
}

/** `textPending`: some pages' text is still to come from OCR, so the document may have no chunks yet. */
export async function indexDocument(input: DocumentInput, expected?: { id: string; contentHash: string }, importBase?: DocumentRevision | null, options: { textPending?: boolean; editBase?: DocumentRevision } = {}) {
  const pages = documentPagesSchema.parse(input.pages);
  const characterCount = pages.reduce((sum, page) => sum + page.text.length, 0);
  if (characterCount > DOCUMENT_LIMITS.characters) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.documents.charLimit") });
  const prepared = buildDocumentChunks(pages, { allowEmpty: options.textPending }).map(chunk => ({ ...chunk, ...documentTerms(documentEmbeddingText(chunk, input)) }));
  const contentHash = hashDocumentContent(JSON.stringify(pages));
  return db.$transaction(async tx => {
    // Vectors are not needed to compare chunks, and a large document holds many.
    const existing = await tx.knowledgeDocument.findUnique({ where: { filename: input.filename }, include: { chunks: { omit: { vector: true, embedding: true } } } });
    if (expected && (!existing || existing.id !== expected.id || existing.contentHash !== expected.contentHash || existing.collection !== (input.collection ?? null))) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.documents.modifiedOrDeleted") });
    }
    const base = options.editBase ?? importBase;
    if (base !== undefined && (base === null ? Boolean(existing) : !existing || existing.id !== base.id || existing.contentHash !== base.contentHash || existing.collection !== base.collection)) {
      throw new ApiError({ code: "CONFLICT", message: t(options.editBase ? "ui.knowledge.document-viewer.documentUpdatedRefreshDetailsBeforeEditing" : "errors.theDocumentWithThisNameChangedAfterPreview") });
    }
    if (options.editBase) {
      const restriction = editRestriction(await tx.knowledgeDocument.findUniqueOrThrow({ where: { id: options.editBase.id }, select: { contentHash: true, ...editAuthority } }));
      if (restriction) throw new ApiError({ code: "CONFLICT", message: t(restriction === "folder" ? "documents.editSynced" : "documents.editOcr") });
    }
    if (!existing && await tx.knowledgeDocument.count({ where: {} }) >= DOCUMENT_LIMITS.documentsPerUser) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.documents.tooManyDocuments") });
    }
    // The library as it would be after this import: every other document's chunks plus this one's.
    const others = await tx.documentChunk.count({ where: existing ? { documentId: { not: existing.id } } : {} });
    if (others + prepared.length > DOCUMENT_LIMITS.libraryChunks) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.documents.libraryFull") });
    }
    // Unchanged content skips the re-chunking, but only when nothing else about
    // the document changed either. The collection is part of what the request
    // asked for: importing the same file into a different topic used to answer
    // "unchanged" and leave the document in the old one, so the move was
    // silently dropped while the interface reported success.
    if (existing?.contentHash === contentHash && existing.indexVersion === DOCUMENT_INDEX_VERSION && !expected
      && (existing.collection ?? null) === (input.collection ?? null)) {
      return { document: await tx.knowledgeDocument.findUniqueOrThrow({ where: { id: existing.id }, select: documentSummarySelect }), change: "unchanged", added: 0, removed: 0, retained: existing.chunks.length };
    }
    const data = { filename: input.filename, collection: input.collection ?? null, format: input.format, byteSize: input.byteSize, pages, contentHash, characterCount, indexVersion: DOCUMENT_INDEX_VERSION, indexedAt: new Date() };
    const document = existing
      ? await tx.knowledgeDocument.update({ where: { id: existing.id }, data })
      : await tx.knowledgeDocument.create({ data });
    const old = new Map((existing?.chunks ?? []).map(chunk => [chunk.chunkKey, chunk]));
    const next = new Set(prepared.map(chunk => chunk.chunkKey));
    const obsolete = (existing?.chunks ?? []).filter(chunk => !next.has(chunk.chunkKey));
    if (obsolete.length) await tx.documentChunk.deleteMany({ where: { id: { in: obsolete.map(chunk => chunk.id) } } });
    const created = prepared.filter(chunk => !old.has(chunk.chunkKey)).map(chunk => ({ ...chunk, id: randomUUID(), documentId: document.id }));
    // Keep parameter batches bounded; the enclosing transaction preserves the previous index on failure.
    for (let offset = 0; offset < created.length; offset += 500) await tx.documentChunk.createMany({ data: created.slice(offset, offset + 500).map(({ terms: _terms, ...chunk }) => chunk) });
    const retained = prepared.filter(chunk => old.has(chunk.chunkKey));
    for (const chunk of retained) {
      const previous = old.get(chunk.chunkKey)!;
      if (previous.ordinal === chunk.ordinal && previous.heading === chunk.heading && previous.tokenCount === chunk.tokenCount) continue;
      await tx.documentChunk.update({ where: { id: previous.id }, data: { ordinal: chunk.ordinal, heading: chunk.heading, tokenCount: chunk.tokenCount } });
    }
    // Vectors whose contextual text changed (a new section path, a collection move) are
    // cleared by the database's own triggers as the rows above are written, whatever
    // path writes them, so no stale semantic evidence survives an update.
    // The keyword index is rewritten whole: a chunk's terms include its section, file name and collection.
    const ids = new Map([...old].map(([key, chunk]) => [key, chunk.id]));
    for (const chunk of created) ids.set(chunk.chunkKey, chunk.id);
    await tx.documentChunkSearch.deleteMany({ where: { chunk: { documentId: document.id } } });
    const search = prepared.map(chunk => ({ chunkId: ids.get(chunk.chunkKey)!, terms: documentSearchText(chunk.terms) }));
    for (let offset = 0; offset < search.length; offset += 500) await tx.documentChunkSearch.createMany({ data: search.slice(offset, offset + 500) });
    if (!expected && (!existing || existing.contentHash !== contentHash || existing.collection !== document.collection)) {
      await recordWorkspaceEvent(tx, { kind: existing ? "document.updated" : "document.imported", entityId: document.id, label: document.filename });
    }
    return {
      document: await tx.knowledgeDocument.findUniqueOrThrow({ where: { id: document.id }, select: documentSummarySelect }),
      change: expected ? "reindexed" : existing ? "updated" : "created", added: created.length, removed: obsolete.length, retained: retained.length,
    };
    // A document at the chunk limit takes about three seconds to write here; Prisma's default of
    // five would fail it on a slower machine. Other database work waits for it meanwhile.
  }, { timeout: 30_000 });
}

export async function getDocument(id: string) {
  const document = await db.knowledgeDocument.findUnique({ where: { id }, select: { ...documentSummarySelect, ...editAuthority, chunks: { orderBy: { ordinal: "asc" }, select: { id: true, text: true, ordinal: true, pageNumber: true } } } });
  if (!document) throw new ApiError({ code: "NOT_FOUND", message: t("lib.documents.notFound") });
  const { folderFiles: _folderFiles, ocr: _ocr, ...view } = document;
  return { ...view, editRestriction: editRestriction(document) };
}

export async function editDocument(id: string, input: { contentHash: string; pages: string[] }) {
  const document = await db.knowledgeDocument.findUnique({ where: { id } });
  if (!document) throw new ApiError({ code: "NOT_FOUND", message: t("lib.documents.notFound") });
  if (document.contentHash !== input.contentHash) {
    throw new ApiError({ code: "CONFLICT", message: t("ui.knowledge.document-viewer.documentUpdatedRefreshDetailsBeforeEditing") });
  }
  const original = documentPagesSchema.parse(document.pages);
  if (original.length !== input.pages.length || input.pages.some((text, index) => text !== original[index].text && /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\ud800-\udfff]/u.test(text))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("documents.invalidEdit") });
  }
  // Page numbers and import metadata come from the stored document, not the editor.
  const pages = original.map((page, index) => ({ pageNumber: page.pageNumber, text: input.pages[index] }));
  await indexDocument({ ...document, pages }, undefined, undefined, { editBase: { id, contentHash: input.contentHash, collection: document.collection } });
}

export async function reindexDocument(id: string) {
  const document = await db.knowledgeDocument.findFirst({ where: { id }, include: { ocr: { select: { status: true } } } });
  if (!document) throw new ApiError({ code: "NOT_FOUND", message: t("lib.documents.notFound") });
  // A scan still being read may have no text to index yet.
  const textPending = Boolean(document.ocr && document.ocr.status !== "done");
  return indexDocument({ ...document, pages: documentPagesSchema.parse(document.pages) }, { id, contentHash: document.contentHash }, undefined, { textPending });
}

export async function deleteDocument(id: string) {
  const result = await db.knowledgeDocument.deleteMany({ where: { id } });
  if (!result.count) throw new ApiError({ code: "NOT_FOUND", message: t("lib.documents.notFound") });
}
