import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { runDesktopMigrations } = require("../../electron-dist/migrations.js");

test("upgrading makes unusable knowledge vectors eligible for rebuilding and preserves the original entries", () => {
  const root = mkdtempSync(join(tmpdir(), "ria-entry-vector-upgrade-"));
  try {
    const databaseFile = join(root, "app.db");
    const options = {
      databaseFile, migrationsDirectory: resolve("src/db/migrations"), backupsDirectory: join(root, "backups"),
      logger: { info() {}, warn() {}, error() {} },
    };
    runDesktopMigrations({ ...options, upToMigration: "20261226090000_subagent_context" });
    const invalid = [
      "[]", "[0,0]", "[1,null]", '[1,"2"]', "[true]", "[[1]]", "null", "{}", "{invalid",
      "[1e999]", "[1e200]", "[1e-200]", JSON.stringify(Array(16_385).fill(1)),
    ];
    const valid = ["[0.1,-0.8]", "[-1,0]", JSON.stringify(Array(16_384).fill(1))];
    const vectors = [...invalid, ...valid];
    const before = new DatabaseSync(databaseFile);
    try {
      const insert = before.prepare(`INSERT INTO memories
        (id, key, value, updatedAt, source, confirmed, embedding, embeddingModelId, embeddingModelProvider)
        VALUES (?, ?, 'original', 1234, 'assistant', 0, ?, 'model', 'openrouter')`);
      vectors.forEach((vector, i) => insert.run(String(i), `key${i}`, vector));
    } finally { before.close(); }

    const upgrade = runDesktopMigrations(options);
    assert.ok(upgrade.applied.includes("20261226100000_repair_entry_vectors"));
    assert.ok(upgrade.backupFile);
    const check = (file: string, upgraded: boolean) => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = database.prepare("SELECT id, key, value, updatedAt, source, confirmed, embedding, embeddingModelId, embeddingModelProvider FROM memories ORDER BY rowid").all();
        assert.equal(rows.length, vectors.length);
        rows.forEach((row, i) => {
          const cleared = upgraded && i < invalid.length;
          assert.deepEqual({ ...row }, {
            id: String(i), key: `key${i}`, value: "original", updatedAt: 1234, source: "assistant", confirmed: 0,
            embedding: cleared ? null : vectors[i], embeddingModelId: cleared ? null : "model", embeddingModelProvider: cleared ? null : "openrouter",
          });
        });
      } finally { database.close(); }
    };
    check(upgrade.backupFile, false);
    check(databaseFile, true);
    assert.deepEqual(runDesktopMigrations(options).applied, []);
    check(databaseFile, true);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir()) || !basename(root).startsWith("ria-entry-vector-upgrade-")) throw new Error("Unexpected upgrade directory");
    rmSync(root, { recursive: true, force: true });
  }
});
