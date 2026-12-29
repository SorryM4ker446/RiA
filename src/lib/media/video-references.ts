import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { workspaceVersion } from "@/lib/server/workspace-version";
import { mediaUrl, VIDEO_MESSAGE_PREFIX } from "./message-codec";

// Older installations could store a managed video URL without a message_media
// row. New writes link their assets in the message transaction. A restart, a
// restore or loss of the last scanned message simply repeats the backfill.
let scanned: { workspace: string; message: string } | undefined;

/** Repair unopened links in the same snapshot as the count, filter or delete
 * claim. Do not rewrite messages or read media files during a library query. */
export async function withVideoReferences<T>(read: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const workspace = await workspaceVersion();
  const previous = scanned?.workspace === workspace ? scanned.message : null;
  const { last, result } = await db.$transaction(async tx => {
    // Seek by the stable message id. Rowids can be reused after deletion.
    const [position] = await tx.$queryRaw<{ latest: string | null; cursor: bigint | null }[]>`
      SELECT (SELECT id FROM messages ORDER BY rowid DESC LIMIT 1) AS latest,
             (SELECT rowid FROM messages WHERE id = ${previous}) AS cursor
      WHERE EXISTS (SELECT 1 FROM media_assets WHERE mediaType IN ('video/mp4','video/webm','video/quicktime'))`;
    const last = position?.latest;
    if (last && last !== previous) {
      // Only parse structured assistant videos, entirely inside SQLite. Large
      // embedded pictures and arbitrary text never cross the client boundary.
      const start = VIDEO_MESSAGE_PREFIX.length + 1, prefix = mediaUrl("");
      await tx.$executeRaw`
        WITH videos AS (
          SELECT id, CASE WHEN json_valid(substr(content, ${start})) THEN substr(content, ${start}) END AS body
          FROM messages WHERE rowid > ${position.cursor ?? 0n} AND role = 'assistant'
            AND substr(content, 1, ${VIDEO_MESSAGE_PREFIX.length}) = ${VIDEO_MESSAGE_PREFIX}
        )
        INSERT OR IGNORE INTO message_media (messageId, assetId)
        SELECT v.id, a.id FROM videos v CROSS JOIN media_assets a
        WHERE json_extract(v.body, '$.type') = 'video-result'
          AND json_type(v.body, '$.text') = 'text' AND json_type(v.body, '$.modelId') = 'text'
          AND coalesce(json_extract(v.body, '$.assetId'), '') = ''
          AND coalesce(json_type(v.body, '$.dataUrl'), 'null') IN ('null','text')
          AND a.id = substr(json_extract(v.body, '$.videoUrl'), ${prefix.length + 1})
          AND json_extract(v.body, '$.videoUrl') = ${prefix} || a.id
          AND a.mediaType IN ('video/mp4','video/webm','video/quicktime') AND a.deletedAt IS NULL`;
    }
    return { last, result: await read(tx) };
  });
  // A failed operation rolls back the links, so only advance after commit.
  scanned = last ? { workspace, message: last } : undefined;
  return result;
}
