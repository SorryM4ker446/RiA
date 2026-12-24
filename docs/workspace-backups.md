# Workspace backups and restore

Open **Backup & restore** from the chat sidebar or Settings in either the browser or Electron. **Create backup** makes a private archive; **Download backup** exports it as a `.riab` file. Importing accepts `.riab` files and `.paib` files exported before the RiA rename; it validates and saves an archive without applying it. Select **Restore**, inspect the counts and model-library differences (including the model names that would be re-added or removed), then type **Restore** to replace the workspace's business data. A restore replaces; it never merges. Because the **My models** library is restored as an archived snapshot, a restore can re-enable a model that was manually removed after the backup was created.

## Contents and privacy

Custom assistant templates and conversation configuration snapshots are included.
The restore preview reports the template count. Restoring maps custom template
identities and preserves snapshots whose original template was deleted. Old
archives default to no templates and no conversation snapshot; newly exported
archives require this version or later. Templates do not grant filesystem access.

Archives are written in format 2: each document's extracted pages, chunks (with
their identities, headings and token counts) and semantic vectors are a gzip block
of their own after the media files, and the manifest describes each block by size
and SHA-256. Restore checks every block before anything is replaced, keeps chunk
identities so citations still resolve, rebuilds the keyword index from the text,
and brings a vector back only when its provider, model and contextual hash still
describe its chunk; any other chunk is embedded again in the background. Archives
from before format 2 still restore: they hold no vectors, so their documents are
embedded again. Builds older than format 2 reject format 2 archives. Memory
embeddings keep their existing archive behavior.

An archive includes conversations/messages/tags, MEMORY.md, memories and embeddings (tagged with the provider and model that created each vector), extracted document text and indexes, private media files and references, generation recipes, model preferences and the **My models** library, retention settings, and up to 5,000 recorded model attempts. OpenRouter catalog snapshots are a refreshable cache and are not included. Older preference and memory records remain importable. Preference documents from before model references were provider-qualified are converted on read: the earliest format becomes explicit migration candidates that are not automatically enabled, and the bare-id format becomes OpenRouter references, because every model this application has called so far was reached through that provider. Original PDF and Word files are excluded. A scan awaiting text recognition has a local working copy only. Reimport the original after restoring to recover any pages that had not been recognized.

Scheduled backups capture related rows together and verify document versions before reading each block. If a document or its index changed in between, the backup stops and keeps the previous archive. When restore reports mismatched document content, check the original documents and make a new backup or select an earlier consistent archive.

The local access credential, desktop encrypted settings, provider API keys, proxy configuration, logs (including saved terminal command logs), per-model context calibration and other archives are excluded. Structured media paths and tool approval credentials are omitted. Conversation text, tool outputs, recipes and documents can themselves contain sensitive information that the user entered; this content is preserved. **Archives are not encrypted.** Protect exported files like the original data and only import trusted archives. Checksums detect corruption, not who authored the file.

The portable archive is a versioned JSON manifest with SHA-256 checksums followed by the original media bytes. New archives start with the `RIAB0001` header and name the `ria-account-backup` format. Archives exported before the RiA rename, with the `PAIB0001` header and `private-ai-account-backup` format, still inspect, import and restore; builds from before the rename do not import archives with the new identifiers. New archives are saved and downloaded as `.riab`. Archives already saved as `.paib` keep that name: they are listed, inspected, downloaded under their own extension, exported, counted by retention and pruned like new ones, and imported archives are saved as `.riab`. It is not a SQLite file or ZIP archive and is not executed as code. Restore rejects unknown formats, invalid relationships, duplicate identifiers, cycles, unrecognized fields, invalid media signatures and checksum/length mismatches. There are no archive-selected filesystem paths.

Backups are private files under `backups/<workspace>/` beside the configured media directory, where `<workspace>` is the hashed local workspace identifier. For the default layout this is next to `app.db`. These archives are separate from Electron's timestamped database migration `.bak` files. Automated cleanup never removes migration backups, unknown files, links or unrelated files.

## Restore safety

[Tasks](tasks.md) and their run history are machine-local, like folder grants: they
are excluded from portable archives. Restore keeps them on this machine, clears run
links to replaced conversations and switches every task off. See
[execution history](execution-history.md). The archive's `tasks` field is kept for
compatibility and is always empty; to-dos in an older archive are not restored.

Stop generation and wait for other requests to finish first. Backup, import and restore operations use a single-process maintenance gate: an in-flight request returns HTTP 409 to a maintenance operation, and a business request during maintenance receives HTTP 503. Chat consumption and persistence retain the gate even after an HTTP reader disconnects. There are no forced cancellations or unlimited retries.

Restore validates files, stages new immutable media paths, and creates a safety archive of the current workspace before changing business rows in one SQLite transaction. The safety backup and the transaction are serialized with model-settings mutations, so a concurrent model removal or settings save cannot interleave with the restored snapshot. The access credential is not part of a restore and stays as it is. Any database failure rolls back the business changes. IDs and internal media/document/source references are remapped, so the same archive can be imported repeatedly without collisions. Document chunks keep their identities from a format 2 archive, since a restore replaces every document; a citation that names a chunk still resolves. A restore requires space for the archive, the safety archive and another copy of its media. A restore's transaction may run for up to 30 minutes, since writing a large knowledge base back takes that long; past it the transaction rolls back rather than running on. Nothing else can change the workspace while it runs.

Pending messages become errors and historical pending tool approvals become denied. Model preferences, backup retention settings and the **My models** library return to their archived values; the restore confirmation shows which models will be re-added or removed, by name and model id, so two providers offering the same id stay distinguishable. Stop active terminal commands and subagents or wait for them to finish before restoring. Connected windows reload after a restore. The safety backup ID identifies the new workspace version on this installation. Drafts, outgoing queues and unconfirmed submissions stay with their previous version, even when a restored conversation has the same title. In **Backup & restore**, select **View previous records** to copy any unsent text, check delivery and select attachments again. Drafts, queues and receipts share the device's composer storage quota. A Home question still waiting for navigation stays in that window's session storage. Copy it before closing the window. Clear reviewed records only after copying what you need.

Previous live media files and files staged by interrupted restores are left as managed orphans, eligible for the existing confirmed media cleanup after its grace period. Archive cleanup errors after a successful commit do not turn that restore into a failure; the response reports `cleanupFailed`. Disk failure, abrupt termination and operating-system interference cannot guarantee file durability. Keep a second copy on separate storage.

Unmigrated legacy video links prevent portable backup creation, including a restore's safety backup. Open the relevant history with its old video directory available to finish migration first. Alternatively close the service and back up SQLite, media and the legacy video directory together. Missing original files cannot be reconstructed.

## Limits and retention

- Archive: 4 GiB; JSON manifest: 32 MiB. Core collections and total messages: at most 10,000 each; documents: as many as the library may hold; usage: 5,000. Each document's pages, chunks and vectors are a gzip block of their own after the media files (format 2); one block may expand to at most 1 GiB.
- Existing file limits remain 8 MiB per attachment, 20 MiB per generated image and 100 MiB per generated video.
- Imports send ordered chunks of at most 8 MiB. This does not raise the existing API/Proxy body limits. One upload can be in progress at a time, with a one-hour lifetime; restarting the service requires re-importing.
- Defaults: retain archives for 30 days and keep at most 10. Configure 1–365 days and 2–20 copies on the backup page. Automatic cleanup always retains the newest completed archive; a newly created safety archive is also preserved during that restore's cleanup.
- Cleanup runs after backup creation, approximately 30 seconds after service startup, and hourly while it remains running. Busy startup checks wait until the next scheduled check. These periodic checks only remove expired archives, so they do not turn other requests away: they are skipped while a backup, import or restore runs, and one started during a check receives HTTP 409. Incomplete files older than an hour are eligible. This is automatic cleanup, not scheduled backup creation.

Explicit deletion is permanent and may delete the last archive after confirmation. The built-in archive is for bounded transfers between installations and for recovery. For larger datasets or a complete installation snapshot, close every service that uses the data and copy the entire database/media/data directories. Do not run an external database writer or a second application service during an in-app backup or restore; the maintenance gate only coordinates this process.

## Local API

A task run holds the same workspace operation gate as foreground requests, from
claiming it through usage accounting, persistence and completion. A restore cannot
begin while a task is running. While a restore is active, polling leaves due tasks
unclaimed; the next poll rechecks whether they are still on. A successful restore
switches every task off, so deferred tasks do not resume automatically.

Conversation collection scopes support the full normal input limit in archives:
12 names of 40 characters, plus separators (491 characters). Existing shorter
version-1 archives remain readable; no database migration is required.

All endpoints retain the normal credential, Host and Origin checks and sanitized error envelope. IDs are server-generated UUIDs; callers cannot select a path.

| Endpoint | Contract |
| --- | --- |
| `GET /api/backups` | List completed archives |
| `POST /api/backups` | Empty body; create an archive, HTTP 201 |
| `GET /api/backups/:id` | Inspect manifest counts and model-library differences; `?download=1` streams the archive |
| `POST /api/backups/:id` | Strict `{ "confirm": true }`, at most 16 KiB; restore and return `safetyBackupId`, `restored`, `cleanupFailed` |
| `DELETE /api/backups/:id` | Permanently delete that archive |
| `POST /api/backups/import` | Strict `{ "bytes": integer }`; return upload ID and chunk size |
| `PUT /api/backups/import/:id?offset=0` | Sequential `application/octet-stream` chunk; return next offset |
| `POST /api/backups/import/:id` | Empty body; validate and finish upload, HTTP 201; no restore |
| `DELETE /api/backups/import/:id` | Cancel an in-progress upload |

See [API security](api-security.md) for quotas, and [Model settings and usage](model-usage.md) for the preference/usage data contained in archives.

## Activity and review snapshots

Archives include retained workspace events (up to 10,000), their coverage
boundary and up to 1,000 daily/weekly review snapshots, including saved commentary
and conversation links. Restore preserves event IDs used by review source links
and remaps surviving source identities with the rest of the business data.
Deleted sources remain explicit historical evidence. Restore itself does not
create completion, document import or memory confirmation events. Pending model
commentary is restored as interrupted and is never automatically replayed.

Older version-1 archives without activity fields remain importable: restoration
starts a new coverage boundary and creates no synthetic past events. The archive
version remains 1 with optional new fields. Older application versions with strict
manifest validation may reject archives containing these fields; create and test
a backup with the target version before rollback. Scheduled execution history
remains excluded and local to the restoring machine. See [Workspace reviews](workspace-reviews.md)
for retention and the distinction between current previews and frozen reports.

## Summary and citation evidence

Chat snapshots include optional history/summary revisions. A valid summary keeps
its covered-message pointer remapped on restore, along with what goes with it: the
tool calls it stands in for, the files and skills to put back, what was put back and
the exact record of what was done. Files named there belong to a machine-local folder
grant, so after a restore elsewhere they are simply not put back. Messages keep the
reference data they were sent with, so the restored conversation repeats it. Summaries without matching revision evidence are cleared, while
original messages remain. Citation snapshots
keep document hashes and answer-time excerpts; structured IDs and local Markdown
source links are remapped to the restored documents and chunks. Old citation
snapshots without hashes remain readable and explicitly unverified.

Pending desktop/local migrations recognize both older account databases and the
current single-workspace schema. Their pre-upgrade SQLite snapshot includes WAL
commits and is a standalone database file; failure to create it stops migration.
This safety snapshot is separate from the portable archive and its retention rules.


Model usage snapshots include optional call source and pre-call estimate fields. Old rows remain unattributed. Restored pending calls become interrupted with unknown billing and are never replayed. Local daily admission counters are not exported or cleared by a restore; restoring older history cannot replenish the current device's allowance. Older strict readers may reject new fields; verify archives before downgrading.

## Backups from before knowledge topics were removed

New archives hold nothing of knowledge topics. An archive written while topics existed still restores: its conversations come back as ordinary conversations, each finished result comes back as a conversation (its brief as the user's message, the result as the answer), and results without text are left out. The restore preview says how many results will come back as conversations. See [document knowledge](document-knowledge.md#upgrading-from-knowledge-topics).

