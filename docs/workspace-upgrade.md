# Local workspace upgrade and recovery

RiA stores one local workspace per installation profile. This guide covers
upgrading an older account-based database and recovering from a failed schema
change. For a portable archive, use [Backup & restore](workspace-backups.md).

## What "an account" means here

Earlier versions created a `User` row per installation and scoped every
conversation, message, memory, task, media asset, document and usage record to
it. The desktop application hid this behind `AUTH_DISABLED=1` and a shared demo
account. The workspace upgrade removes that layer: one local workspace owns the
data, and access is protected by the local application credential instead.

## What runs before the migration

```
npm run workspace:status     # read-only plan: what would be converted, and how
npm run workspace:prepare    # snapshot + record the adopted account
npm run workspace:restore    # put the newest verified snapshot back
npm run workspace:inventory  # read-only report of every local data file
```

Desktop startup prepares any required account conversion before applying
database migrations. In a checkout, `npm run dev` also prepares and migrates
its database. The commands above default to the development workspace.
`APP_RUNTIME=test` selects the checkout's isolated test workspace. For
`APP_RUNTIME=desktop`, the tools use `DESKTOP_DATA_DIR` when set and otherwise
use the profile's `data` folder. Check this path before running these commands.
`LOCAL_DATABASE_FILE` overrides the runtime default. Media, backups and the
account choice then default to the directory containing that database.
`LOCAL_MEDIA_DIRECTORY` (or the server's `MEDIA_DIRECTORY`) and
`LOCAL_BACKUPS_DIRECTORY` can select other locations. The latter controls
database snapshots, pre-migration backups and the saved account choice.
Portable archives live in `backups` beside the media directory. If earlier versions
stored snapshots elsewhere, set `LOCAL_BACKUPS_DIRECTORY` to that directory
when recovering them.
Check the database and backup paths with `npm run workspace:status` before
using a command that writes data. Close RiA and any development service
using that database before a manual conversion or restore.

Desktop upgrade messages use your saved interface language. Before you select
one, RiA uses the system language preference. The command-line tools report
progress in English. Both keep original paths and underlying diagnostics.

If the active database cannot be read, preparation stops before migration.
Check the reported path and error before restoring or retrying. The status
and preparation commands return exit code 2 for either `needs-review` or
`needs-owner-choice`. Use `--json` to distinguish them by the `state` field.

The preparation step:

1. Inspects the database read-only: every account and how much content it owns.
2. Decides which account to adopt.
3. Creates or reuses a verified account-conversion snapshot in
   `backups/<timestamp>-pre-upgrade/` under the selected data folder. It includes
   the database, counts, a checksum and an inventory of referenced media.
4. Verifies the snapshot before recording the account choice.

Preparation obtains exclusive SQLite access and checkpoints committed WAL
changes before copying the database. A busy database stops the operation.
The saved choice can also contain checksums for the verified snapshot and
the prepared database. Repeating preparation reuses that recovery point only
when the selected account and database contents still match. A file with
just `ownerId` remains valid.

If the accounts, their content counts or the saved choice change after
inspection, preparation stops. Run `npm run workspace:status` again and
review the current accounts. The migration also checks the selected account
inside the write transaction. A database with multiple accounts requires
a prepared choice, including after a restore.

The converted workspace keeps the selected account's content. The snapshot
preserves the other accounts as they were before conversion.

Changing the selection before migration keeps the previous account's portable
archives separate. RiA sets aside its copies in a sibling folder ending in
`-before-upgrade` and can reuse them if you select that account again.
`workspace-archive-owner.json` beside the archive folders records whose files
are currently available. Restoring the database or editing the account choice
leaves this record intact. Keep it and the archive folders together during
recovery. If two archives have the same name and different contents,
preparation stops to prevent overwriting one. If a database-only restore
leaves older archives without an owner record, preparation checks them against
the selected account's originals. Move unidentified archives to a separate
safe location before retrying.

## How the account is chosen

| Situation | Behaviour |
| --- | --- |
| No database, or a database without accounts | Initialize the workspace directly; nothing to convert. |
| Exactly one account, with or without content | Adopt it automatically. |
| Several accounts, but only one holds content | Adopt the one with content. |
| Several accounts with content | **Stop and ask.** No snapshot is taken and no data is touched until a choice exists. |

A placeholder account (the demo user with no conversations, tasks, memories or
media) never counts as content, so an ordinary installation upgrades without
prompting.

To preview an account choice and then save it, replace `owner-id` with an ID
from the status report and run the commands separately.

```
npm run workspace:status -- --adopt owner-id
npm run workspace:prepare -- --adopt owner-id
```

An explicit `--adopt` takes precedence for that invocation. With `--status`,
it only previews the choice. Preparing records the choice after verifying
the snapshot and preparing the workspace files. A rejected ID or unreadable
database leaves the saved choice untouched.

Without `--adopt`, RiA first checks `<backups>/workspace-adoption.json`.
The file has the following format.

```json
{ "version": 1, "ownerId": "cmt4aw3vg0000v1j0gkv9bhei" }
```

RiA checks `LOCAL_WORKSPACE_OWNER` only when the file is absent. If the
file is unreadable or names an unavailable account, correct it or move it
aside before setting the environment variable. IDs may contain up to 100
letters (A–Z, a–z), digits, underscores and dashes.

## Recovering from a failed upgrade

Check which type of backup you have before trying to recover.

- **Account-conversion snapshot.** The `-pre-upgrade` directory contains the
  database and `snapshot.json`, which identifies the source database,
  checksum, adopted account and counts. When present, `media-index.json`
  lists referenced files and flags missing ones. `npm run workspace:restore`
  selects the latest verified snapshot matching the selected database path,
  skipping damaged copies and unreadable manifests.
  If it replaces an existing database it saves the previous file as
  `app.db.<timestamp>-before-restore.bak`.
- **Pre-migration database backup.** When there are pending migrations for
  an existing workspace, the migrator first creates a standalone
  `backups/app.db.<timestamp>.<id>.bak` including committed SQLite WAL changes.
  If that backup fails, the upgrade stops. The account-conversion command
  above only reads snapshot directories.
- **Portable archive.** A `.riab` file includes managed media and has its own
  [restore procedure](workspace-backups.md#restore-safety).

Keep a separate copy of the complete [data folder](data-location.md#what-lives-where)
before rollback. Database snapshots omit both media bytes and the desktop
composer's separate draft and queue database.

## Media files

Snapshots record media references but do not copy media bytes, because the
library can be large. `npm run workspace:inventory` reports the media files that
exist and flags the ones a database refers to but that are missing, so a
missing file is visible before an upgrade rather than after.
After a database restore, preparation can recreate a missing workspace copy
of the selected account's media if the original file remains available.

## Why foreign-key handling matters

SQLite runs cascading deletes whenever a referenced row disappears. Removing the
account tables naively deletes every conversation, message, memory and media row
with them. The migration therefore:

1. rebuilds every table that references `users` **before** `users` is dropped,
2. removes rows of accounts that were not adopted while their conversations
   still exist,
3. runs with foreign-key enforcement switched off around the transaction,
   because SQLite ignores `PRAGMA foreign_keys` inside an open transaction,
4. verifies the result with `PRAGMA foreign_key_check` and
   `PRAGMA integrity_check` afterwards.

Both the desktop migrator and the local development migration path honour this
contract.

## Migration ledgers

Browser development and desktop startup use the same migrator. It checks
`desktop_migrations` and records each migration in the same transaction as
its schema and data changes. A failed transaction leaves that migration
pending for the next start. An older database may still contain Prisma's
`_prisma_migrations` table.
