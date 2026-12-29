import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DesktopLogger } from "./logger";
import { migrationDataSteps } from "./migration-steps";

type MigrationRecord = { name: string };

function listMigrationNames(migrationsDirectory: string): string[] {
  return readdirSync(migrationsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(migrationsDirectory, entry.name, "migration.sql")))
    .map((entry) => entry.name)
    .sort();
}

function createBackup(database: DatabaseSync, databaseFile: string, backupsDirectory: string): string | null {
  if (!existsSync(databaseFile) || statSync(databaseFile).size === 0) return null;
  mkdirSync(backupsDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const backupFile = join(backupsDirectory, `${basename(databaseFile)}.${timestamp}.${randomUUID()}.bak`);
  // SQLite snapshots include committed WAL data and produce a standalone file.
  database.prepare("VACUUM INTO ?").run(backupFile);
  return backupFile;
}

/**
 * SQLite ignores `PRAGMA foreign_keys` inside a transaction, so a migration
 * that rebuilds tables has to be applied with enforcement disabled around the
 * transaction and checked explicitly before commit. Dropping "users" or "chats" while
 * enforcement is on would cascade and delete the user's content.
 *
 * The chain this reads is also the test corpus the workspace fixtures and the
 * tests/desktop/*-migration.test.ts version ranges are built from, so several
 * migration names are referenced by name in code. See
 * src/db/migrations/README.md before renaming or merging one.
 */
function applyMigrationBatch(database: DatabaseSync, directory: string, names: string[]) {
  const totalChanges = () => Number((database.prepare("SELECT total_changes() AS count").get() as { count: number }).count);
  const changes: { migrationName: string; rowsChanged: number }[] = [];
  database.exec("PRAGMA foreign_keys = OFF;");
  try {
    database.exec("BEGIN IMMEDIATE;");
    const recorded = database.prepare('SELECT 1 FROM "desktop_migrations" WHERE "name" = ?');
    for (const migrationName of names) {
      // A second process may have finished initialization while we waited.
      if (recorded.get(migrationName)) continue;
      // The account conversion deletes every other owner's rows. Check
      // the prepared choice under the same write lock as those deletes.
      if (migrationName === "20260901100000_single_user_workspace") {
        const prepared = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_workspace_adoption'").get();
        if (prepared) {
          const choice = database.prepare(`SELECT (count(*) = 1 AND count(users.id) = 1)
            OR (count(*) = 0 AND NOT EXISTS (SELECT 1 FROM users)) AS valid
            FROM local_workspace_adoption AS choice LEFT JOIN users ON users.id = choice.ownerId`).get();
          if (!choice?.valid) throw new Error("The selected account is unavailable. Prepare the workspace upgrade again.");
        } else if (database.prepare("SELECT 1 FROM users LIMIT 1 OFFSET 1").get()) {
          throw new Error("Multiple accounts without a prepared choice. Prepare the workspace upgrade again.");
        }
      }
      const sql = readFileSync(join(directory, migrationName, "migration.sql"), "utf8");
      const before = totalChanges();
      database.exec(sql);
      migrationDataSteps[migrationName]?.(database);
      const rowsChanged = totalChanges() - before;
      const violation = database.prepare("PRAGMA foreign_key_check").get();
      if (violation) throw new Error(`Migration ${migrationName} left a foreign key violation: ${JSON.stringify(violation)}`);
      database.prepare('INSERT INTO "desktop_migrations" ("name") VALUES (?)').run(migrationName);
      changes.push({ migrationName, rowsChanged });
    }
    database.exec("COMMIT;");
    return changes;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK;");
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys = ON;");
  }
}

export function runDesktopMigrations(input: {
  databaseFile: string;
  migrationsDirectory: string;
  backupsDirectory: string;
  logger: DesktopLogger;
  /**
   * Highest migration name to apply. Upgrade flows leave this open so every
   * pending migration runs; tests use it to exercise one migration range.
   */
  upToMigration?: string;
}): { applied: string[]; backupFile: string | null } {
  mkdirSync(dirname(input.databaseFile), { recursive: true });
  const migrationNames = listMigrationNames(input.migrationsDirectory).filter(
    (name) => !input.upToMigration || name <= input.upToMigration,
  );
  const database = new DatabaseSync(input.databaseFile);
  let backupFile: string | null = null;
  const applied: string[] = [];

  try {
    database.exec("PRAGMA foreign_keys = ON;");
    database.exec("PRAGMA busy_timeout = 5000;");
    database.exec(`
      CREATE TABLE IF NOT EXISTS "desktop_migrations" (
        "name" TEXT NOT NULL PRIMARY KEY,
        "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const known = new Set(
      (database.prepare('SELECT "name" FROM "desktop_migrations"').all() as MigrationRecord[]).map(
        (record) => record.name,
      ),
    );

    const pending = migrationNames.filter(name => !known.has(name));
    if (pending.length) {
      // Initialize an empty workspace atomically so each step can share
      // one commit and no backup captures a partly initialized schema.
      const fresh = !known.size && !database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name <> 'desktop_migrations' AND name NOT GLOB 'sqlite_*' LIMIT 1",
      ).get();
      if (!fresh) {
        backupFile = createBackup(database, input.databaseFile, input.backupsDirectory);
        if (backupFile) input.logger.info("Created database backup before migration", { backupFile });
      }
      for (const batch of fresh ? [pending] : pending.map(name => [name])) {
        for (const change of applyMigrationBatch(database, input.migrationsDirectory, batch)) {
          applied.push(change.migrationName);
          input.logger.info("Applied desktop database migration", change);
        }
      }
    }

    const integrity = database.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    if (integrity?.integrity_check !== "ok") {
      throw new Error(`SQLite integrity check failed: ${integrity?.integrity_check || "unknown result"}`);
    }

    return { applied, backupFile };
  } finally {
    database.close();
  }
}
