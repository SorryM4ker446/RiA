import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { DesktopLocale } from "./settings";
import { listKnownLocalDatabases, type AppRuntime } from "./data-paths";
import {
  buildWorkspaceInventory,
  decideWorkspaceAdoption,
  inspectLegacyDataset,
  LEGACY_INVENTORY_VERSION,
  readLegacyOwners,
  type LegacyOwnerProfile,
  type LocalWorkspaceInventory,
} from "./legacy-inventory";
import {
  checkpointWorkspace,
  listWorkspaceSnapshots,
  readSnapshotManifest,
  restoreWorkspaceSnapshot,
  sha256File,
  verifyWorkspaceSnapshot,
  withWorkspaceDatabase,
  type SnapshotManifest,
  type WorkspaceSnapshot,
} from "./workspace-snapshot";

/**
 * Local workspace upgrade decisions.
 *
 * Before the workspace stops being account-scoped, the previous state is
 * inventoried and snapshotted, one account is adopted, and the adopted account
 * is recorded where the migration can read it. Nothing here deletes data: an
 * account that is not adopted stays in the snapshot.
 */

export const WORKSPACE_ADOPTION_TABLE = "local_workspace_adoption";
export const WORKSPACE_SELECTION_FILE = "workspace-adoption.json";
export const WORKSPACE_SELECTION_ENV = "LOCAL_WORKSPACE_OWNER";

// Keep this in sync with src/lib/local/workspace.ts. Electron code is compiled
// separately and cannot import the Next.js alias-bound module.
const LOCAL_WORKSPACE_ID = "cmt4aw3vg0000v1j0gkv9bhei";
const MEDIA_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

export type WorkspaceUpgradeState = "ready" | "needs-owner-choice" | "needs-review";

export type WorkspaceUpgradePlan = {
  state: WorkspaceUpgradeState;
  locale: DesktopLocale;
  runtime: AppRuntime;
  databaseFile: string;
  mediaDirectory: string | null;
  backupsDirectory: string;
  inventory: LocalWorkspaceInventory;
  /** True when the database still carries accounts and needs the migration. */
  needsConversion: boolean;
  adoptionOwner: LegacyOwnerProfile | null;
  snapshot: WorkspaceSnapshot | null;
  selectionFile: string;
  recordedOwnerId?: string | null;
  message: string;
};

function candidateDatasets(
  runtime: AppRuntime,
  checkoutRoot: string,
  databaseFile: string,
  mediaDirectory: string | null,
  includeOtherWorkspaces: boolean,
) {
  // Only the active workspace is upgraded. Other installations on the machine
  // are reported for the operator, never migrated behind the user's back, and
  // tests keep them out of the plan so results do not depend on the machine.
  void runtime;
  const datasets = [{ databaseFile, mediaDirectory }];
  if (!includeOtherWorkspaces) return datasets;
  for (const candidate of new Set(listKnownLocalDatabases(checkoutRoot))) {
    if (candidate !== databaseFile && existsSync(candidate)) {
      datasets.push({ databaseFile: candidate, mediaDirectory: null });
    }
  }
  return datasets;
}

function isConverted(inventory: ReturnType<typeof inspectLegacyDataset>): boolean {
  return !inventory.tables.includes("users");
}

function sanitizeOwnerId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 100) return null;
  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

/** Read-only. Only preparation may create a snapshot or record the choice. */
export function planWorkspaceUpgrade(input: {
  runtime: AppRuntime;
  checkoutRoot: string;
  databaseFile: string;
  mediaDirectory: string | null;
  backupsDirectory: string;
  environment?: NodeJS.ProcessEnv;
  /** An explicit account for this invocation, including a read-only preview. */
  adoptOwnerId?: string;
  locale?: DesktopLocale;
  now?: Date;
  /** Include databases of other installations as read-only context. */
  includeOtherWorkspaces?: boolean;
}): WorkspaceUpgradePlan {
  const environment = input.environment ?? process.env;
  const locale = input.locale ?? "zh-CN";
  const english = locale === "en-US";
  const databases = candidateDatasets(
    input.runtime,
    input.checkoutRoot,
    input.databaseFile,
    input.mediaDirectory,
    input.includeOtherWorkspaces ?? true,
  );
  const inventory = buildWorkspaceInventory({
    datasets: databases,
    locale,
    ...(input.now ? { now: () => input.now as Date } : {}),
  });
  const active = inventory.datasets[0];
  const selectionFile = join(input.backupsDirectory, WORKSPACE_SELECTION_FILE);
  const base = {
    locale,
    runtime: input.runtime,
    databaseFile: input.databaseFile,
    mediaDirectory: input.mediaDirectory,
    backupsDirectory: input.backupsDirectory,
    inventory,
    selectionFile,
  };

  // Only the active file can block the upgrade. An unreadable file also has
  // an empty table list, which is not proof that it has already been converted.
  const decision = decideWorkspaceAdoption([active], locale);
  if (decision.action === "review") {
    return {
      ...base,
      state: "needs-review",
      needsConversion: false,
      adoptionOwner: null,
      snapshot: null,
      message: [decision.reason, active.databaseFile, active.unreadableReason].filter(Boolean).join("\n"),
    };
  }

  if (isConverted(active)) {
    return {
      ...base,
      state: "ready",
      needsConversion: false,
      adoptionOwner: null,
      snapshot: null,
      message: active.tables.length === 0 ? decision.reason : english
        ? "This database is already a single-user workspace. No conversion is needed."
        : "数据库已经是单用户工作区，无需转换。",
    };
  }

  const recorded = readRecordedOwner(selectionFile);
  const rawRequested = input.adoptOwnerId ?? (recorded ? recorded.ownerId : environment[WORKSPACE_SELECTION_ENV] || undefined);
  let selectionHint = english
    ? `Write {"ownerId":"..."} to ${selectionFile} or set ${WORKSPACE_SELECTION_ENV}.`
    : `可在 ${selectionFile} 写入 {"ownerId":"..."} 或设置 ${WORKSPACE_SELECTION_ENV}。`;
  if (input.adoptOwnerId !== undefined) {
    selectionHint = english ? "Run --status to list accounts, then retry --adopt with an available ID."
      : "请用 --status 查看账户列表，再用 --adopt 指定可用的 ID。";
  } else if (recorded) {
    selectionHint = english
      ? `Correct the ownerId in ${selectionFile}, or move the file aside before setting ${WORKSPACE_SELECTION_ENV}.`
      : `请修改 ${selectionFile} 中的 ownerId，或先移走该文件再设置 ${WORKSPACE_SELECTION_ENV}。`;
  }
  function requireChoice(reason: string): WorkspaceUpgradePlan {
    return {
      ...base,
      state: "needs-owner-choice",
      needsConversion: true,
      adoptionOwner: null,
      snapshot: null,
      message: reason + (english ? " " : "") + selectionHint,
    };
  }
  if (rawRequested === null) {
    const message = english ? "Could not read the saved account choice." : "无法读取保存的账户选择。";
    return requireChoice(recorded?.error ? `${message}\n${recorded.error}\n` : message);
  }
  const requestedOwner = sanitizeOwnerId(rawRequested);
  if (rawRequested !== undefined && !requestedOwner) {
    return requireChoice(english
      ? "The previous account ID is invalid. Use 1 to 100 letters, digits, underscores or hyphens."
      : "旧账户 ID 长度不符或含有不支持的字符。请使用 1 到 100 个英文字母、数字、下划线或短横线。");
  }
  const ownerById = active.owners.find((owner) => owner.id === requestedOwner);
  if (requestedOwner && !ownerById) {
    return requireChoice(english
      ? `Account ${requestedOwner} was not found in this data file. Choose an available account.`
      : `已配置的旧账户 ${requestedOwner} 不在当前数据文件中，请重新选择一个可用账户。`);
  }

  if (ownerById) {
    return {
      ...base,
      state: "ready",
      needsConversion: true,
      adoptionOwner: ownerById,
      recordedOwnerId: recorded?.ownerId,
      snapshot: null,
      message: english ? `Use the selected account ${ownerById.id}.` : `将沿用已选择的旧账户 ${ownerById.id}。`,
    };
  }

  if (decision.action === "choose") {
    const accounts = decision.candidates.map((candidate) => candidate.ownerId).join(english ? ", " : "、");
    return requireChoice(english
      ? `Choose one of the accounts containing data: ${accounts}.`
      : `旧数据中有多个账户存在内容，需要先选择一个：${accounts}。`);
  }

  const adoptionOwner = active.owners.find((owner) => owner.id === (decision.action === "migrate" ? decision.ownerId : "")) ?? null;
  return {
    ...base,
    state: "ready",
    needsConversion: true,
    adoptionOwner,
    snapshot: null,
    message: decision.reason,
  };
}

type Preparation = { snapshotSha256: string; preparedDatabaseSha256: string };
function readRecordedOwner(selectionFile: string): { ownerId: string | null; error?: string; preparation?: Preparation } | null {
  try {
    const parsed = JSON.parse(readFileSync(selectionFile, "utf8")) as { ownerId?: unknown; preparation?: Preparation };
    return { ownerId: typeof parsed?.ownerId === "string" ? parsed.ownerId : null, preparation: parsed?.preparation };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A damaged choice file must not silently select a different account.
    return { ownerId: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export function writeRecordedOwner(selectionFile: string, ownerId: string, preparation?: Preparation) {
  replaceSelection(selectionFile, `${JSON.stringify({ version: LEGACY_INVENTORY_VERSION, ownerId, preparation }, null, 2)}\n`);
}

function replaceSelection(selectionFile: string, content: string | Buffer) {
  mkdirSync(dirname(selectionFile), { recursive: true });
  const temporary = `${selectionFile}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx", flush: true });
    renameSync(temporary, selectionFile);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

function publishOwner(file: string, ownerId: string, undo: Array<() => void>) {
  const previous = existsSync(file) ? readFileSync(file) : undefined;
  writeRecordedOwner(file, ownerId);
  undo.push(() => previous ? replaceSelection(file, previous) : unlinkSync(file));
}

/**
 * Takes the pre-upgrade snapshot, records the adopted account in the backups
 * directory, and writes the same choice into the database so the migration can
 * read it. Safe to call more than once.
 */
export function prepareWorkspaceUpgrade(plan: WorkspaceUpgradePlan): WorkspaceUpgradePlan {
  if (!plan.needsConversion || plan.state !== "ready") return plan;

  const owner = plan.adoptionOwner;
  const english = plan.locale === "en-US";
  return withWorkspaceDatabase(plan.databaseFile, plan.locale, (database, capture) => {
    // A previously empty account can acquire content between the preview
    // and the lock, invalidating even an automatic choice.
    const owners = readLegacyOwners(database);
    if (!isDeepStrictEqual(owners, plan.inventory.datasets[0].owners) || (owner && !owners.some(item => item.id === owner.id))) {
      throw new Error(english ? "The previous accounts changed. Review the workspace again before upgrading."
        : "旧账户或其内容已更改，请重新检查工作区后再升级。");
    }
    const hasAdoption = plan.inventory.datasets[0].tables.includes(WORKSPACE_ADOPTION_TABLE);
    if (!owner && !hasAdoption && !existsSync(archiveOwnerPath(plan))) return plan;
    if (existsSync(plan.selectionFile)) {
      if (!lstatSync(plan.selectionFile).isFile()) throw new Error(english
        ? `Invalid account choice file: ${plan.selectionFile}` : `账户选择文件无效：${plan.selectionFile}`);
      accessSync(plan.selectionFile, constants.W_OK);
    }
    const recorded = readRecordedOwner(plan.selectionFile);
    if (recorded?.ownerId !== plan.recordedOwnerId && recorded?.ownerId !== owner?.id) {
      throw new Error(english ? "The saved account choice changed. Review the workspace again before upgrading."
        : "已保存的账户选择发生变化，请重新检查工作区后再升级。");
    }

    // Recovery chooses the newest snapshot for this database. Reuse it only
    // for its exact source or the state produced by preparing that source.
    const { latest } = latestVerifiedSnapshot(plan);
    let recovery: { directory: string; snapshot: WorkspaceSnapshot | null; digest: string } | undefined;
    if (latest) {
      const { manifest } = latest;
      const prepared = recorded?.ownerId === owner?.id ? recorded?.preparation : undefined;
      const digest = sha256File(plan.databaseFile);
      if (manifest.adoptedOwner?.id === owner?.id &&
        (manifest.databaseSha256 === digest ||
          (prepared?.snapshotSha256 === manifest.databaseSha256 && prepared?.preparedDatabaseSha256 === digest))) {
        recovery = { directory: latest.directory, snapshot: null, digest: manifest.databaseSha256 };
      }
    }
    if (!recovery) {
      const snapshot = capture({
        mediaDirectory: plan.mediaDirectory,
        backupsDirectory: plan.backupsDirectory,
        inventory: plan.inventory.datasets[0],
        adoptedOwner: owner,
        decisionReason: plan.message,
        suffix: "pre-upgrade",
      });
      const verification = verifyWorkspaceSnapshot(snapshot.directory, plan.locale);
      if (!verification.ok) {
        const reason = verification.problems.join(" ");
        throw new Error(english ? `Pre-upgrade snapshot verification failed: ${reason}` : `升级前快照校验失败：${reason}`);
      }
      recovery = { directory: snapshot.directory, snapshot, digest: snapshot.manifest.databaseSha256 };
    }
    const { directory, snapshot } = recovery;
    const previousId = hasAdoption
      ? database.prepare(`SELECT ownerId FROM "${WORKSPACE_ADOPTION_TABLE}"`).get()?.ownerId
      : owners.find(item => item.id === LOCAL_WORKSPACE_ID)?.id;
    const undo: Array<() => void> = [];
    database.exec("BEGIN IMMEDIATE");
    try {
      prepareArchives({ ...plan, ownerId: owner?.id ?? null, previousId: typeof previousId === "string" ? previousId : undefined }, english, undo);
      if (owner) {
        migrateLegacyWorkspaceFiles(database, { ...plan, ownerId: owner.id }, undo);
        recordAdoption(database, owner.id);
        // Publish the choice while a failure can still roll back the database.
        if (recorded?.ownerId !== owner.id) publishOwner(plan.selectionFile, owner.id, undo);
      } else if (hasAdoption && !owners.length) {
        database.exec(`DELETE FROM "${WORKSPACE_ADOPTION_TABLE}"`);
      }
      database.exec("COMMIT");
    } catch (error) {
      const failures = [error];
      for (const revert of undo.reverse()) {
        try { revert(); } catch (failure) { failures.push(failure); }
      }
      if (failures.length > 1) throw new AggregateError(failures, english
        ? `Could not fully revert workspace files. Recovery snapshot: ${directory}` : `工作区文件回退不完整。恢复快照：${directory}`);
      throw error;
    }
    checkpointWorkspace(database);
    if (owner) writeRecordedOwner(plan.selectionFile, owner.id, {
      snapshotSha256: recovery.digest, preparedDatabaseSha256: sha256File(plan.databaseFile),
    });
    const detail = snapshot
      ? english ? `Created a pre-upgrade snapshot at ${directory}` : `已创建升级前快照 ${directory}。`
      : english ? `Reused the existing snapshot at ${directory}` : `复用已有快照 ${directory}。`;
    return { ...plan, snapshot, message: `${plan.message} ${detail}` };
  });
}

function hashedWorkspaceDirectory(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

function assertDirectory(path: string, label: string, english: boolean) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(english ? `Unsafe ${label}: ${path}` : `${label} 不安全：${path}`);
}

function archiveOwnerPath(input: { mediaDirectory: string | null; backupsDirectory: string }) {
  const root = input.mediaDirectory ? join(dirname(input.mediaDirectory), "backups") : input.backupsDirectory;
  return join(root, "workspace-archive-owner.json");
}

/** Complete archives are listed beside media. Keep copies from an earlier
 * choice out of the active folder, even if the legacy ID is the workspace ID. */
function prepareArchives(input: {
  mediaDirectory: string | null; backupsDirectory: string; ownerId: string | null; previousId?: string;
}, english: boolean, undo: Array<() => void>) {
  const archiveOwnerFile = archiveOwnerPath(input);
  const root = dirname(archiveOwnerFile);
  if (existsSync(root)) assertDirectory(root, english ? "backup root" : "备份根目录", english);
  const live = join(root, hashedWorkspaceDirectory(LOCAL_WORKSPACE_ID));
  const saved = (id: string) => join(root, hashedWorkspaceDirectory(id) + "-before-upgrade");
  const source = (id: string) => {
    if (id === LOCAL_WORKSPACE_ID) return saved(id);
    const hash = hashedWorkspaceDirectory(id);
    return existsSync(join(root, hash)) ? join(root, hash) : join(input.backupsDirectory, hash);
  };
  const archives = (dir: string) => {
    if (!existsSync(dir)) return [];
    assertDirectory(dir, english ? "previous backup folder" : "旧备份目录", english);
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.(?:paib|riab)$/.test(entry.name))
      .map(entry => entry.name);
  };
  const move = (from: string, to: string) => {
    if (existsSync(to)) throw new Error(english ? `Backup already exists: ${to}` : `同名备份已存在：${to}`);
    renameSync(from, to);
    undo.push(() => renameSync(to, from));
  };
  // A restore rolls back only the database. The user may also replace the
  // selection file. Keep ownership of the live archives with the files.
  if (existsSync(archiveOwnerFile) && !lstatSync(archiveOwnerFile).isFile()) {
    throw new Error(english ? `Invalid archive owner file: ${archiveOwnerFile}` : `归档所属账户文件无效：${archiveOwnerFile}`);
  }
  const active = readRecordedOwner(archiveOwnerFile);
  if (active && !active.ownerId) throw new Error(english
    ? `Could not read the archive owner: ${archiveOwnerFile}` : `无法读取归档所属账户：${archiveOwnerFile}`);
  const { ownerId } = input;
  const previousId = active?.ownerId ?? input.previousId;
  const incoming = new Map<string, string>();
  if (ownerId) {
    for (const dir of new Set([saved(ownerId), source(ownerId)])) {
      for (const name of archives(dir)) incoming.set(name, join(dir, name));
    }
    // A database-only restore can leave copies made before archive ownership
    // was recorded. Existing copies must also pass the content check below.
    if (!previousId && archives(live).some(name => !incoming.has(name))) {
      throw new Error(english
        ? `Cannot verify the archive owner. Set aside the unidentified backups before upgrading: ${live}`
        : `无法确认归档所属账户。请先将归属不明的备份另行保存，再升级：${live}`);
    }
  }
  if (incoming.size) mkdirSync(live, { recursive: true });
  if (existsSync(live)) assertDirectory(live, english ? "new backup folder" : "新备份目录", english);
  if (previousId && previousId !== ownerId) {
    // The previous account can have new backups here, or its original
    // directory may have moved since the last preparation. Preserve both.
    for (const name of archives(live)) {
      const copy = join(live, name);
      const replacement = incoming.get(name);
      if (replacement && sha256File(copy) !== sha256File(replacement)) {
        throw new Error(english ? `Different backup already exists: ${copy}` : `同名备份内容不同：${copy}`);
      }
      const previous = saved(previousId);
      mkdirSync(previous, { recursive: true });
      assertDirectory(previous, english ? "saved backup folder" : "保留备份目录", english);
      move(copy, join(previous, name));
    }
  }
  if (!ownerId) {
    if (active) {
      const previous = readFileSync(archiveOwnerFile);
      unlinkSync(archiveOwnerFile);
      undo.push(() => replaceSelection(archiveOwnerFile, previous));
    }
    return;
  }
  // Publish after the old files are parked and before the first new file.
  if (active?.ownerId !== ownerId) publishOwner(archiveOwnerFile, ownerId, undo);
  for (const [name, from] of incoming) {
    const to = join(live, name);
    const parked = join(saved(ownerId), name);
    if (existsSync(to)) {
      if (!lstatSync(to).isFile() || sha256File(from) !== sha256File(to)) {
        throw new Error(english ? `Different backup already exists: ${to}` : `同名备份内容不同：${to}`);
      }
    } else if (existsSync(parked)) {
      assertDirectory(saved(ownerId), english ? "saved backup folder" : "保留备份目录", english);
      if (!lstatSync(parked).isFile() || (from !== parked && sha256File(from) !== sha256File(parked))) {
        throw new Error(english ? `Different backup already exists: ${parked}` : `同名备份内容不同：${parked}`);
      }
      move(parked, to);
    } else {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      undo.push(() => unlinkSync(to));
    }
  }
}

/**
 * The old account-scoped storage used sha256(ownerId) in the database
 * path. Move the adopted account's references to the
 * stable workspace hash before the SQL migration removes the owner column.
 * Files are copied, not moved, so the verified snapshot remains a complete
 * recovery point if a later migration fails.
 */
function migrateLegacyWorkspaceFiles(database: DatabaseSync, input: {
  locale: DesktopLocale;
  mediaDirectory: string | null;
  ownerId: string;
}, undo: Array<() => void>) {
  const english = input.locale === "en-US";
  const oldDirectoryName = hashedWorkspaceDirectory(input.ownerId);
  const newDirectoryName = hashedWorkspaceDirectory(LOCAL_WORKSPACE_ID);

  if (input.mediaDirectory && existsSync(input.mediaDirectory)) {
    assertDirectory(input.mediaDirectory, english ? "media root folder" : "媒体根目录", english);
    const oldMediaDirectory = join(input.mediaDirectory, oldDirectoryName);
    const newMediaDirectory = join(input.mediaDirectory, newDirectoryName);
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_assets'")
      .get() as { name?: string } | undefined;
    if (table?.name === "media_assets") {
      const assets = database
        .prepare('SELECT "id", "mediaType", "relativePath" FROM "media_assets" WHERE "userId" = ?')
        .all(input.ownerId) as Array<{ id?: string; mediaType?: string; relativePath?: string }>;
      const updates: Array<{ id: string; relativePath: string }> = [];
      for (const asset of assets) {
        const extension = asset.mediaType ? MEDIA_EXTENSIONS[asset.mediaType] : undefined;
        const id = String(asset.id ?? "");
        const oldRelativePath = String(asset.relativePath ?? "");
        if (!extension || !id || /[\\/]/.test(id)) continue;
        const filename = `${id}.${extension}`;
        const newPath = `${newDirectoryName}/${filename}`;
        if (oldRelativePath !== `${oldDirectoryName}/${filename}` && oldRelativePath !== newPath) continue;
        const sourceFile = join(oldMediaDirectory, filename);
        const targetFile = join(newMediaDirectory, filename);
        // A snapshot taken after a previous preparation already references
        // the copy, which may since have been cleaned as unreferenced.
        if (oldRelativePath === newPath && existsSync(targetFile)) continue;
        if (existsSync(sourceFile)) {
          assertDirectory(oldMediaDirectory, english ? "previous media folder" : "旧媒体目录", english);
          if (!lstatSync(sourceFile).isFile() || lstatSync(sourceFile).isSymbolicLink()) {
            throw new Error(english ? `Unsafe previous media file: ${sourceFile}` : `旧媒体文件不安全：${sourceFile}`);
          }
          mkdirSync(newMediaDirectory, { recursive: true });
          assertDirectory(newMediaDirectory, english ? "new media folder" : "新媒体目录", english);
          if (existsSync(targetFile)) {
            const targetStat = lstatSync(targetFile);
            if (!targetStat.isFile() || targetStat.isSymbolicLink()) throw new Error(english ? `Unsafe new media file: ${targetFile}` : `新媒体文件不安全：${targetFile}`);
            if (sourceFile !== targetFile && sha256File(sourceFile) !== sha256File(targetFile)) {
              throw new Error(english ? `Different media already exists: ${targetFile}` : `同名媒体内容不同：${targetFile}`);
            }
          } else {
            copyFileSync(sourceFile, targetFile, constants.COPYFILE_EXCL);
            undo.push(() => unlinkSync(targetFile));
          }
        }
        if (oldRelativePath !== newPath) updates.push({ id, relativePath: newPath });
      }
      if (updates.length > 0) {
        const update = database.prepare('UPDATE "media_assets" SET "relativePath" = ? WHERE "id" = ? AND "userId" = ?');
        for (const updateRow of updates) update.run(updateRow.relativePath, updateRow.id, input.ownerId);
      }
    }
  }
}

/**
 * The migration reads the adopted account from this table. Writing it here, not
 * in SQL, keeps the choice explicit and auditable.
 */
export function recordAdoptionInDatabase(databaseFile: string, ownerId: string) {
  const database = new DatabaseSync(databaseFile);
  try {
    database.exec("BEGIN IMMEDIATE");
    recordAdoption(database, ownerId);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

function recordAdoption(database: DatabaseSync, ownerId: string) {
  database.exec(`CREATE TABLE IF NOT EXISTS "${WORKSPACE_ADOPTION_TABLE}" (
    "ownerId" TEXT NOT NULL PRIMARY KEY,
    "decidedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  database.prepare(`DELETE FROM "${WORKSPACE_ADOPTION_TABLE}" WHERE "ownerId" <> ?`).run(ownerId);
  database.prepare(`INSERT OR IGNORE INTO "${WORKSPACE_ADOPTION_TABLE}" ("ownerId") VALUES (?)`).run(ownerId);
}

type SnapshotLocation = { locale?: DesktopLocale; databaseFile: string; backupsDirectory: string };

function latestVerifiedSnapshot(input: SnapshotLocation): {
  latest?: { directory: string; manifest: SnapshotManifest };
  latestFailure?: string;
} {
  const snapshots = listWorkspaceSnapshots(input.backupsDirectory);
  let latestFailure: string | undefined;
  for (const directory of snapshots.reverse()) {
    try {
      const { sourceDatabaseFile } = readSnapshotManifest(directory, input.locale);
      if (!sourceDatabaseFile || relative(sourceDatabaseFile, input.databaseFile) !== "") continue;
      const { manifest, problems, ok } = verifyWorkspaceSnapshot(directory, input.locale);
      if (ok) return { latest: { directory, manifest } };
      latestFailure ??= [directory, ...problems].join("\n");
    } catch (error) {
      latestFailure ??= [directory, error instanceof Error ? error.message : String(error)].join("\n");
    }
  }
  return { latestFailure };
}

/** Reverts the live database to the newest verified pre-upgrade snapshot. */
export function restoreLatestWorkspaceSnapshot(input: SnapshotLocation): { restoredFrom: string; replacedBackupFile: string | null } {
  const english = input.locale === "en-US";
  const { latest, latestFailure } = latestVerifiedSnapshot(input);
  if (latest) return restoreWorkspaceSnapshot({ snapshotDirectory: latest.directory, targetDatabaseFile: input.databaseFile, locale: input.locale });
  const message = english ? "No verified pre-upgrade snapshot matches this database." : "没有找到与该数据库匹配且通过校验的升级前快照。";
  throw new Error([message, input.databaseFile, latestFailure ?? input.backupsDirectory].join("\n"));
}
