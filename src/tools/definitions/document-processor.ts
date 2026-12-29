import { documentReadSchema, documentConvertSchema, documentExportUrl, exportFilename, conversionNotes } from "@/lib/document-processor/schema";
import { loadAttachmentDocument, loadProcessorDocument } from "@/lib/document-processor/service";
import { implementBuiltin } from "../implement";

export const documentProcessorTools = {
  readDocument: implementBuiltin("readDocument", {
    access: { resource: "documents", write: false },
    execute: async ({ input, signal, documentCollections, recordDocument }) => {
      const parsed = documentReadSchema.parse(input); signal?.throwIfAborted();
      const document = await loadProcessorDocument(parsed.documentId, { collections: documentCollections }); signal?.throwIfAborted();
      recordDocument?.(document.source.id, document.source.contentHash);
      const end = Math.min(document.content.length, parsed.offset + parsed.limit);
      let position = 0;
      // Where each page's part of the excerpt starts. The excerpt itself is sent once, in text: it used to be
      // repeated page by page as well, which sent the same words to the model twice.
      const pages = document.pages.flatMap(page => { const start = position; position += page.text.length + 2; return start < end && start + page.text.length > parsed.offset ? [{ pageNumber: page.pageNumber, offset: Math.max(start, parsed.offset) }] : []; });
      return { documentId: parsed.documentId, filename: document.filename, contentHash: document.source.contentHash, characterCount: document.content.length, offset: parsed.offset, text: document.content.slice(parsed.offset, end), pages, nextOffset: end < document.content.length ? end : null, notes: conversionNotes() };
    },
  }),
  convertDocument: implementBuiltin("convertDocument", {
    access: { resource: "documents", write: false },
    execute: async ({ input, signal, documentCollections, recordDocument }) => {
      const parsed = documentConvertSchema.parse(input); signal?.throwIfAborted();
      const { format, targetLocale } = parsed;
      const options = { format, ...(targetLocale ? { targetLocale } : {}) };
      if (parsed.attachmentId) {
        const document = await loadAttachmentDocument(parsed.attachmentId, signal, targetLocale); signal?.throwIfAborted();
        const source = { attachmentId: parsed.attachmentId };
        return { ...source, ...options, filename: exportFilename(document.filename, format), downloadUrl: documentExportUrl(source, format, targetLocale), notes: conversionNotes() };
      }
      const document = await loadProcessorDocument(parsed.documentId!, { collections: documentCollections }); signal?.throwIfAborted();
      recordDocument?.(document.source.id, document.source.contentHash);
      const source = { documentId: document.source.id, contentHash: document.source.contentHash };
      return { ...source, ...options, filename: exportFilename(document.filename, format), downloadUrl: documentExportUrl(source, format, targetLocale), notes: conversionNotes() };
    },
  }),
};
