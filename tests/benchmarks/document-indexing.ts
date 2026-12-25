/**
 * node --import ./tests/helpers/register-typescript.ts tests/benchmarks/document-indexing.ts 10000
 * Offline, one fresh process per size. Counts rows delivered to JS, not SQLite page reads.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createTestDatabase } from "../helpers/database";
import { fixtureLibraryItem } from "../helpers/model-fixture";
import { seedTestModelPreferences } from "../helpers/model-library";
import { providerState } from "../helpers/model-provider";

const size = Number(process.argv[2] ?? 1000);
assert.ok([1000, 10000].includes(size));
const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { PrismaClient } = await import("@prisma/client");
const { sqliteDatasourceUrl } = await import("@/db/sqlite-url");
const client = new PrismaClient({ datasourceUrl: sqliteDatasourceUrl(process.env.DATABASE_URL) });
let rows = 0, largestRead = 0;
function count(length: number) {
  rows += length;
  largestRead = Math.max(largestRead, length);
}
const measured = client.$extends({ query: {
  knowledgeDocument: { async findUnique({ args, query }) {
    const result = await query(args);
    if (result && "chunks" in result && Array.isArray(result.chunks)) count(result.chunks.length);
    return result;
  } },
  documentChunk: { async findMany({ args, query }) {
    const result = await query(args);
    count(result.length);
    return result;
  } },
} });
// Install the instrumented client before loading the indexing functions.
Object.assign(globalThis, { prisma: measured });
const { db } = await import("@/db");
const { DOCUMENT_INDEX_VERSION } = await import("@/lib/documents/chunks");
const { indexDocumentEmbeddings } = await import("@/lib/documents/semantic");
const { conversationApprovalRule } = await import("@/lib/local-files/workspace");
const model = { providerId: "openrouter", modelId: "openai/text-embedding-3-small" } as const;
const sample = Array.from({ length: 1024 }, (_, i) => Math.sin(i));
providerState.embeddingFunction = () => sample;

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  return { n: samples.length, p95: +samples[Math.ceil(samples.length * 0.95) - 1].toFixed(2), max: +samples.at(-1)!.toFixed(2) };
}

async function measure(stage: string, expected: number, id: string, chatId: string) {
  rows = largestRead = 0;
  providerState.embeddingCalls.length = 0;
  const saves: number[] = [], approvals: number[] = [];
  let running = true, batches = 0, peak = process.memoryUsage.rss();
  const start = performance.now();
  async function probe(times: number[], operation: () => Promise<unknown>) {
    do {
      const due = performance.now() + 20;
      await delay(20);
      await operation();
      times.push(performance.now() - due);
      peak = Math.max(peak, process.memoryUsage.rss());
    } while (running);
  }
  const probes = Promise.all([
    probe(saves, () => db.message.create({ data: { chatId, role: "user", content: "sample" } })),
    probe(approvals, () => conversationApprovalRule(chatId)),
  ]);
  try {
    for (;;) {
      const result = await indexDocumentEmbeddings(id, "fixture", model);
      batches++;
      assert.equal(result.remaining, Math.max(0, expected - batches * 32));
      if (!result.remaining) break;
    }
  } finally {
    running = false;
    await probes;
  }
  assert.equal(providerState.embeddingCalls.flat().length, expected);
  console.log(JSON.stringify({ size, stage, batches, rows, largestRead, ms: Math.round(performance.now() - start),
    peakMiB: Math.round(peak / 2 ** 20), saveMs: stats(saves), approvalMs: stats(approvals) }));
  assert.equal(rows, size, "each valid vector or missing input is read once across the run");
  assert.ok(largestRead <= 256, "even the cold index is read in bounded pages");
}

try {
  const settings = await seedTestModelPreferences(db);
  settings.embedding = model;
  settings.library = [...settings.library, { ...fixtureLibraryItem(model.modelId, ["embedding"]), providerId: model.providerId }];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const chat = await db.chat.create({ data: { title: "probe" } });
  const chunks = Array.from({ length: size }, (_, ordinal) => ({
    ordinal, chunkKey: String(ordinal), text: String(ordinal) + "文档索引测试内容".repeat(32),
  }));
  const text = chunks.map(row => row.text).join("\n\n");
  const { id } = await db.knowledgeDocument.create({ data: {
    filename: "sample.md", format: "md", contentHash: "fixture", indexVersion: DOCUMENT_INDEX_VERSION,
    pages: [{ pageNumber: null, text }], characterCount: text.length, byteSize: Buffer.byteLength(text),
  }, select: { id: true } });
  await db.documentChunk.createMany({ data: chunks.map(chunk => ({ ...chunk, documentId: id })) });
  await measure("initial", size, id, chat.id);
  await db.documentChunk.updateMany({ where: { documentId: id, ordinal: { gte: size * 0.9 } }, data: { heading: "changed" } });
  await measure("incremental", size / 10, id, chat.id);
} finally {
  await db.$disconnect();
  cleanup();
}
