-- Updating the revision rewrites the document row, including the full pages
-- JSON. Coalesce those updates inside one indexing transaction. Other writers,
-- including older builds, still invalidate search on each vector update.
CREATE TABLE "document_vector_batches" (
  "documentId" TEXT NOT NULL PRIMARY KEY
);

DROP TRIGGER "document_chunks_vector_update";
CREATE TRIGGER "document_chunks_vector_update"
AFTER UPDATE OF "vector", "embeddingModelId", "embeddingModelProvider", "embeddingContextHash" ON "document_chunks"
WHEN NOT EXISTS (SELECT 1 FROM "document_vector_batches" WHERE "documentId" = NEW."documentId")
BEGIN
  UPDATE "knowledge_documents" SET "vectorRevision" = "vectorRevision" + 1 WHERE "id" = NEW."documentId";
END;

CREATE TRIGGER "document_vector_batch_complete" AFTER DELETE ON "document_vector_batches"
BEGIN
  UPDATE "knowledge_documents" SET "vectorRevision" = "vectorRevision" + 1 WHERE "id" = OLD."documentId";
END;

-- Moving a document still clears the old context immediately. During a
-- replacement the enclosing batch publishes the revision for this change too.
DROP TRIGGER "knowledge_documents_vector_context";
CREATE TRIGGER "knowledge_documents_vector_context" AFTER UPDATE OF "filename", "collection" ON "knowledge_documents"
WHEN OLD."filename" IS NOT NEW."filename" OR OLD."collection" IS NOT NEW."collection"
BEGIN
  UPDATE "document_chunks" SET "vector" = NULL, "embedding" = NULL, "embeddingModelId" = NULL, "embeddingModelProvider" = NULL, "embeddingContextHash" = NULL
  WHERE "documentId" = NEW."id";
  UPDATE "knowledge_documents" SET "vectorRevision" = "vectorRevision" + 1
  WHERE "id" = NEW."id" AND NOT EXISTS (SELECT 1 FROM "document_vector_batches" WHERE "documentId" = NEW."id");
END;

DROP TRIGGER "document_chunks_vector_delete";
CREATE TRIGGER "document_chunks_vector_delete" AFTER DELETE ON "document_chunks"
WHEN OLD."vector" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "document_vector_batches" WHERE "documentId" = OLD."documentId")
BEGIN
  UPDATE "knowledge_documents" SET "vectorRevision" = "vectorRevision" + 1 WHERE "id" = OLD."documentId";
END;

-- Search holds chunk IDs and indexing resumes in (ordinal, id) order.
-- A move invalidates both documents even when no vector bytes change.
CREATE TRIGGER "document_chunks_vector_identity"
AFTER UPDATE OF "id", "documentId", "ordinal" ON "document_chunks"
WHEN OLD."id" IS NOT NEW."id" OR OLD."documentId" IS NOT NEW."documentId" OR OLD."ordinal" IS NOT NEW."ordinal"
BEGIN
  UPDATE "knowledge_documents" SET "vectorRevision" = "vectorRevision" + 1
  WHERE "id" IN (OLD."documentId", NEW."documentId")
    AND "id" NOT IN (SELECT "documentId" FROM "document_vector_batches");
END;
