-- Older builds could store a failed embedding as a non-null JSON array.
-- Check the same shape and squared norm as entryVector once during upgrade.
-- The existing indexer will rebuild missing vectors with the selected model.
UPDATE "memories"
SET "embedding" = NULL, "embeddingModelId" = NULL, "embeddingModelProvider" = NULL
WHERE "embedding" IS NOT NULL AND CASE
  -- Accept strict JSON text and SQLite JSONB. Keep malformed input away from json_each.
  WHEN NOT json_valid("embedding", 9) THEN 1
  WHEN json_array_length("embedding") NOT BETWEEN 1 AND 16384 THEN 1
  ELSE (
    SELECT count(*) FILTER (WHERE part.type NOT IN ('integer', 'real')) > 0
      OR total(part.value * part.value) <= 0
      OR total(part.value * part.value) > 1.7976931348623157e308
    FROM json_each("memories"."embedding") AS part
  )
END;
