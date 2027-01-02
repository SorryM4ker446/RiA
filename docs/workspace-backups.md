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
and restores usable vectors with their provider and model when the contextual
hash still matches the passage. Some older format 2 archives contain unreadable
vectors or references to unknown providers. RiA skips those vectors and keeps
the associated text. Import and restore still reject vector ranges that overlap,
leave gaps or extend beyond the block. With an embedding model configured, the library
can rebuild missing or incompatible vectors in the background. This can send
text to the provider and incur charges. Archives from before format 2 contain
no document vectors. Older readers reject format 2 archives.

An archive includes conversations/messages/tags, MEMORY.md, memories and embeddings (tagged with the provider and model that created each vector), extracted document text and indexes, private media files and references, generation recipes, model preferences and the **My models** library, retention settings, and up to 5,000 recorded model attempts. Provider catalog snapshots are a refreshable cache and are excluded. Older preference and memory records remain importable. When reading [legacy preferences](model-usage.md#local-api-and-configuration), RiA offers the earliest selections as migration candidates and interprets version 2 model IDs as OpenRouter references. Original PDF and Word files are excluded. A scan awaiting text recognition has a local working copy only. Reimport the original after restoring to recover any pages that had not been recognized.

Scheduled backups capture related rows together and verify document versions before reading each block. If a document or its index changed in between, the backup stops and keeps the previous archive. When restore reports mismatched document content, check the original documents and make a new backup or select an earlier consistent archive.

The local access credential, desktop encrypted settings, provider API keys, proxy configuration, logs (including saved terminal command logs), per-model context calibration and other archives are excluded. Structured media paths and tool approval credentials are omitted. Conversation text, tool outputs, recipes and documents can themselves contain sensitive information that the user entered; this content is preserved. **Archives are not encrypted.** Protect exported files like the original data and only import trusted archives. Checksums detect corruption, not who authored the file.

A portable archive contains a versioned JSON manifest and SHA-256 checksums, followed by the original media bytes and, in format 2, the compressed document blocks. New archives use the `RIAB0001` header and the `ria-account-backup` format. RiA can inspect, import and restore archives from before the rename with the `PAIB0001` header and `private-ai-account-backup` format. Older builds may reject newer files.

Existing `.paib` files keep their extension when downloaded or exported and follow the same retention rules as `.riab` files. RiA saves newly created and imported archives as `.riab`. Restore rejects unknown formats, invalid relationships, duplicate identifiers, cycles, unrecognized fields, invalid media signatures and checksum or length mismatches. RiA selects the destination paths.

Backups are private files under `backups/<workspace>/` beside the configured media directory, where `<workspace>` is the hashed local workspace identifier. For the default layout this is next to `app.db`. These archives are separate from Electron's timestamped database migration `.bak` files. Automated cleanup never removes migration backups, unknown files, links or unrelated files.

## Restore safety

[Tasks](tasks.md) and their run history stay on this machine. The archive keeps a task's conversation with the [memory setting](long-term-memory.md) in effect at backup time. It comes back as an ordinary conversation. The archive's `tasks` field stays empty for compatibility. Restoring an older archive skips its to-dos.

The same transaction that replaces the workspace also applies these changes.

- RiA switches off the device's scheduled tasks and clears their links to replaced conversations. Pending task approvals close. Their notices are marked read and task notices for those conversations lead to **Tasks**.
- RiA withdraws directory grants and disables local extensions and plugins. The restore reports how many schedules and folder grants were affected. Review these settings before turning automation back on or granting access again.
- If any of those changes fails, the whole replacement rolls back.

Before a manual backup or restore, let active work finish. This includes terminal commands, background sub-agents and responses still being saved after a window disconnects. A busy service can reject a maintenance request with HTTP 409. During exclusive maintenance other workspace requests receive HTTP 503. Scheduled backups can take a consistent snapshot while a conversation continues. They still exclude a simultaneous restore.

Restore validates files, stages new immutable media paths, and creates a safety archive of the current workspace before changing business rows in one SQLite transaction. The safety backup and the transaction are serialized with model-settings mutations, so a concurrent model removal or settings save cannot interleave with the restored snapshot. The access credential is not part of a restore and stays as it is. Any database failure rolls back the business changes. IDs and internal media/document/source references are remapped, so the same archive can be imported repeatedly without collisions. Document chunks keep their identities from a format 2 archive, since a restore replaces every document; a citation that names a chunk still resolves. A restore requires space for the archive, the safety archive and another copy of its media. A restore's transaction may run for up to 30 minutes, since writing a large knowledge base back takes that long; past it the transaction rolls back rather than running on. Nothing else can change the workspace while it runs.

Pending messages become errors and unresolved tool approvals are denied. Restore reinstates model preferences, backup retention and **My models**. The confirmation lists model names and provider-qualified identifiers so you can check what will change.

[Access records](../src/lib/models/access.ts) belong to this installation and its current credentials. Restoring preferences cannot grant or clear provider permissions.

An archive can contain native provider data from the original messages. During [restore](../src/lib/backups/restore.ts), [`parsePortableMessage`](../src/lib/backups/archive.ts) keeps visible reasoning, text and tool order. It preserves validated [display labels and text ranges](local-api.md#reconnect-steer-or-stop) so RiA can still separate earlier output from the answer. It removes private replay items and native text phases because the archive cannot establish their origin. The [restore tests](../tests/server/backups.test.ts) compare archive contents with restored messages, including similarly named fields inside extension results.

Connected windows reload after a restore. The safety backup ID identifies the new workspace version on this installation. Drafts, outgoing queues and unconfirmed submissions stay on the device with the previous version. Restoring the archive cannot send them again. See [desktop data location](data-location.md#what-lives-where).

In **Backup & restore**, select **View previous records** to copy unsent text, check delivery and select attachments again. Drafts, queues and receipts share the device's composer storage quota. A Home question still waiting for navigation stays in that window's session storage. Copy it before closing the window. Clear reviewed records only after copying what you need.

Previous live media files and files staged by interrupted restores are left as managed orphans, eligible for the existing confirmed media cleanup after its grace period. Archive cleanup errors after a successful commit do not turn that restore into a failure; the response reports `cleanupFailed`. Disk failure, abrupt termination and operating-system interference cannot guarantee file durability. Keep a second copy on separate storage.

Preview and restore accept earlier model preferences (versions 1–3) and map video mode to chat. New archives use version 4 preferences. Stored videos, their input references and historical charges survive the conversion. Keep an original archive and a full pre-upgrade data copy for older builds.

Portable backups include older video links that already point to a video in the local media library, even if the conversation has never been reopened. Unresolved links still prevent backup creation, including a restore's safety backup. For videos in the old public directory, open the relevant history with that directory available to finish migration first. Alternatively close the service and back up SQLite, media and the legacy video directory together. Missing original files cannot be reconstructed.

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

Assistant templates keep their document collection choices. A conversation's former knowledge-topic scope is discarded when importing a legacy archive.

All endpoints retain the normal credential, Host and Origin checks and sanitized error envelope. IDs are server-generated UUIDs; callers cannot select a path.

| Endpoint | Contract |
| --- | --- |
| `GET /api/backups` | List completed archives |
| `POST /api/backups` | Empty body; create an archive, HTTP 201 |
| `GET /api/backups/:id` | Inspect manifest counts and model-library differences; `?download=1` streams the archive |
| `POST /api/backups/:id` | Strict `{ "confirm": true }`, at most 16 KiB. Returns `safetyBackupId`, `restored`, `cleanupFailed`, `pausedSchedules` and `revokedDirectoryGrants`. |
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

Older version-1 archives without activity fields remain importable. Restoration
starts a new coverage boundary and creates no synthetic past events. Older
applications with strict manifest validation may reject newer archives. Check
compatibility with the target version before rollback. Scheduled execution history
remains excluded and local to the restoring machine. See [Workspace reviews](workspace-reviews.md)
for retention and the distinction between current previews and frozen reports.

## Summary and citation evidence

RiA preserves message order even when several messages have the same timestamp.
For a valid summary it updates the history boundary and the references from
saved excerpts to the original questions and applied corrections. If RiA cannot
verify which history a summary covers, it discards that summary and keeps the
messages. Stored file references still require a current folder grant.

Citations keep the excerpt shown with the answer. Restore updates local document
links and passage anchors. For an older archive that used a different document
hash, only citations of the archived revision receive the new version. A citation
of earlier text still warns that the document changed. Citations without version
evidence remain readable and unverified.

Desktop and local development migrations make a separate [database backup](workspace-upgrade.md#recovering-from-a-failed-upgrade)
before changing an existing workspace. It includes committed SQLite WAL data.
If RiA cannot create that backup, migration stops. Portable archive retention
leaves migration backups alone.

Model usage snapshots include optional call source and pre-call estimates. Rows without a recorded source remain unattributed. Older memory calls keep their original `tool` source. Versions that predate the `memory-extraction` and `memory-topics` sources can reject an archive containing those values or fail to export a database that contains them. Keep a pre-upgrade backup for rollback.

Restore marks pending calls interrupted with unknown billing and leaves the device's daily allowance counters in place. RiA never replays those calls.

## Backups from before knowledge topics were removed

New archives hold nothing of knowledge topics. An archive written while topics existed still restores: its conversations come back as ordinary conversations, each finished result comes back as a conversation (its brief as the user's message, the result as the answer), and results without text are left out. The restore preview says how many results will come back as conversations. See [document knowledge](document-knowledge.md#upgrading-from-knowledge-topics).

