# Local integration API

RiA package preview, skills.sh search/details, installation and lifecycle endpoints under `/api/plugins`
are documented in [Plugin packages](plugin-packages.md#persistence-and-api).

Local document parsing, draft conversion and version-bound downloads are described
in [Document processing and export](document-processor.md#local-api).

External tool discovery, connection configuration and activation are documented
in [Extensions](extensions.md#local-management-api), including official Registry
search and exact-version details under `/api/extensions/registry`. These endpoints use the same
local authentication and restore gates. Tool calls follow the conversation’s approval rule.

Task runs, their history and sanitized diagnostics are documented in
[Tasks](tasks.md#api) and [execution history and recovery](execution-history.md).

These routes serve the shared UI and authenticated local integrations. Callers need a valid session and must satisfy the [request security checks](api-security.md). Desktop-only operations also require the desktop runtime. Keep credentials out of scripts and documentation.

`GET /api/health` is the service readiness probe. `GET /api/local-access` exchanges a one-time browser development code. The desktop main process establishes the desktop session separately. `POST /api/desktop/handoff` is an internal shutdown reservation held by the main process while the service exits. Integrations should close their own operations before a restart.

When a running client discovers a required update, the main process sends the same authenticated POST with `X-RiA-Desktop-Action: required-update`. A 204 response confirms the service has stopped accepting new workspace operations for its lifetime. Protected requests then return 503. The installer still needs a separate exclusive handoff, which returns 409 while work remains active.

## Workspace replacement

Clients can send the workspace version from the `ready` event as `X-RiA-Workspace` on local workspace requests. An outdated version returns HTTP 409. Keep the version that owned a draft, queue entry or pending action until the operation ends. After a `restored` event or a different version on reconnect, reload the workspace and set previous unsent text aside for manual review. A version identifies the current data and grants no access. Integrations that omit this optional header retain the existing API behavior.

`GET /api/backups/exports` lists recorded exports. On desktop, `POST /api/backups/exports` accepts an existing backup `id` and a user-selected `destination` to write a copy. Check the [backup contents and exclusions](workspace-backups.md) before copying the unencrypted archive.

## Conversation and message pagination

`GET /api/conversations` returns 30 active conversations by default, pinned first and then ordered by newest last-message time. `GET /api/conversations/:id/messages` returns the newest 50 messages, ordered oldest to newest within that page. Both accept `limit` (1–100) and an opaque `cursor`, and return:

```json
{
  "data": [],
  "pageInfo": { "nextCursor": null, "hasMore": false }
}
```

For another page, send the returned `nextCursor` to the same endpoint. Append conversation pages; prepend older message pages. A null cursor ends traversal. Do not construct or reuse cursors across users or conversations. Invalid, duplicate or unknown pagination parameters return `400 VALIDATION_ERROR`; authorization runs first. Existing clients must follow `pageInfo` instead of assuming `data` contains all history.

Ordering uses timestamp plus ID, so equal timestamps are deterministic and deleting a cursor's original row does not break traversal. Conversation activity can move a row to the front between requests: refresh the first page to see new activity. This is a live list, not a frozen snapshot. Clients deduplicate IDs when merging pages.

The sidebar's conversation list requests the next page only as it is scrolled to its end; the transcript offers “Load earlier messages”. Reloading restores the selected active conversation by its detail endpoint even when it is outside the first page; archived selections are not restored into the sidebar. Stale page responses are ignored after switching conversations. Conversation details count messages without loading their bodies or migrating media; media migration runs only for messages actually read.

Conversation lists also accept `q`, `tag`, `state` and `workspace`. Cursors belong to the selected filters. Start a fresh page after changing a filter. See [Conversation management](conversation-management.md) for literal full-history search, organization, atomic confirmed bulk deletion and Markdown/JSON exports. Summary responses add `pinned`, `archived` and `tags`; default list reads exclude archived conversations.

Chat submissions send at most the latest 100 loaded messages. With `storedHistory: true`, as used by the chat page, the service reads saved history for new user turns and adds the submitted question. This keeps a deleted or replaced answer from another window out of the next model request. Regeneration in this mode uses the existing stored question and its preceding history and rejects a reply that no longer belongs to that branch. When claiming an approval, the service checks that the saved history revision is unchanged and the approval still belongs to the latest reply. If either check fails, it returns HTTP 409 without applying the decision. Automatic review, including review inside a subagent, takes user instructions from the same confirmed history as the model. Review excerpts are bounded, and the decision cache distinguishes different history revisions, instructions, summaries and workspaces. Local integrations that supply their own explicit history can omit this option. The server context window, summary and excerpts then decide what reaches the model, independent of how many pages are loaded for display. Regeneration checks the target user message and subsequent affected history, preserves earlier messages, and rejects concurrent changes to the affected range. Regenerating near the beginning of a long conversation can therefore inspect a large affected range.

## Running turns and conversation events

`POST /api/chat` starts a turn held by the service. Disconnecting a reader leaves the turn running. A matching saved submission can return its receipt. A competing new turn in the same conversation gets `409 CONFLICT`. The chat page queues the new message until the current turn ends.

All supplied conversation identifiers (`chatId`, `conversationId`, `id`) must agree and refer to an existing conversation. A missing target returns `404`, including after deletion. Clients that previously supplied a new ID on the first turn must first create it with `POST /api/conversations`. Never reuse a deleted ID for a new conversation. A first submission without identifiers or stored history still creates a conversation. Single and bulk deletion return `409` without deleting any targets when one is answering or running a background agent. A turn cannot start while its conversation is being deleted.

For a new user submission, the client sends `x-ria-submission: <chatId>.<clientMessageId>` so a concurrent status lookup can wait while the request body is still being read. Only the validated body determines what is saved. A transient `data-submission-saved` event carries the client message ID after the message has been saved and before answer content. An open stream or a context preparation notice alone does not confirm a write. If the connection ends without a receipt, `GET /api/conversations/:id/messages/:clientMessageId?submission=1` waits for that submission's pending write or refusal and returns `{ "data": true }` for a saved user message or `{ "data": false }` if absent. If this lookup fails, the client keeps the submission for reconciliation when history reloads and does not resend it automatically.

Use a unique client message ID for each new submission. A retry with the same ID and identical user content returns the write receipt once the first submission is saved, even if its answer failed or its model or workspace is no longer available. To request another answer, regenerate the existing reply or send a follow-up with a new ID. Reusing the ID for different content or an existing assistant message produces a `CONFLICT` error before any save receipt. The status lookup checks only whether a user row exists for that ID.

Earlier assistant calls that cannot be replayed as tool results can be represented as historical text. Active approval decisions still require valid inputs. A failed or stopped turn with no reply text, reasoning or tool calls retains the user message and any run record without creating an empty assistant message.

Regeneration replaces the affected stored history only after successful generation and persistence. To reconcile a regeneration after a stop or disconnected stream, the message list accepts the `x-ria-wait-turn-id` header with the UUID previously sent as `x-ria-turn-id`. The read waits for that request's parsing and turn reservation to settle before returning saved history. The client uses the saved branch before another turn is submitted, including when the provider filters or truncates a replacement.

When opening the latest question for editing, capture the displayed last message ID and the original question text. Send that ID as `expectedTailId` with `PATCH /api/conversations/:id/messages/:messageId`. Include `expectedTextHash` to protect against another edit that kept both message IDs. It is the lowercase SHA-256 hex digest of the trimmed, decoded question text in UTF-8. This optional check requires `content` and `expectedTailId`. The service returns `409` if the tail changed, the question is no longer the last user message, or the original text check fails. The response includes the saved message in `data` and the new `historyRevision`. To automatically regenerate, use `storedHistory: true`, `trigger: "regenerate-message"`, the edited question's `messageId` and `expectedEdit: { historyRevision, tailId }` with the same tail ID. A changed revision, new user message or changed tail causes a conflict. Reload history before continuing. Explicit branch replacement can omit `expectedEdit`.

Editing the prompt or reply of a historical video request in place returns `409` even when the caller omits `expectedTailId`. The same protection applies to recognized video failures. A retry cannot replace a branch containing either kind of record. Submit a new turn to preserve the original exchange.

Chat retries that would overwrite a standalone image result or a recognized image generation failure also return `409`. Send the revised prompt in a new turn. Explicitly replacing the image result itself through the message API still updates its media references. Images generated by a tool within a chat answer remain part of that answer.

Model calls wait for a slot when **Maximum concurrent calls** is reached. The stream sends transient `data-turn-status` parts with `state` set to `queued` (with `ahead`), `running`, `reviewing` or `retrying` (with `attempt`, `seconds` and the Unix timestamp `retryAt` in milliseconds). Reconnecting readers use the remaining wait until `retryAt`, falling back to `seconds` for older services. Nested calls can queue during a reply. The [turn](../src/lib/agent/turn-context.ts) leaves the queue when its last wait ends. Use the submission receipt to confirm a save. A later failure can still arrive as an `error` part.

The initial `modelLabel` reflects the requested selection. When the service confirms a successful reply, the final message metadata can include `answeredBy` with `providerId` and `modelId`. The final label then reflects that model, including a fallback. Older messages may have only a display label. Use the structured reference for attribution and the call records to review individual attempts.

### Reconnect, steer or stop

| Request | Behavior |
| --- | --- |
| [`GET /api/chat/:id/stream`](../src/app/api/chat/%5Bid%5D/stream/route.ts) | Replay the current turn from the start and follow it live. Send `x-ria-resume-turn-id` to attach only to a particular turn. Send `x-ria-seen-run-id` only for a reply already loaded from storage. Returns `204` when no stream is available, the requested turn differs or the seen run matches `x-chat-run-id`. |
| `POST /api/chat/:id/stream` | Sends a correction to the active reply. Use the current steering target as described below. |
| `DELETE /api/chat/:id/stream?turnId=...` | Targets the submission identified by `x-ria-turn-id`, including a queued turn. Older callers can supply `runId` or `messageId` for an active turn. Check `data.stopped`. Missing, invalid or stale identifiers and turns already saving their final result return `false`. |

Use a fresh UUID in `x-ria-turn-id` on the original POST. For an existing conversation, include `x-ria-turn-chat-id` so a stop during body parsing can be matched to that conversation. [Turn IDs](../src/lib/chat/live-turns.ts) also identify tool-free answers, which have no agent run ID.

A resumed UI stream identifies the turn with transient `data-turn-identity`. When complete events are already available, `data-turn-replay` gives their range before replay begins. Its `data.textLength` counts ordinary text in UTF-16 units, so the UI can display existing text immediately. Its `data.length` counts nonempty text and reasoning deltas in UTF-16 units. Each empty delta and every other event, including a tool parameter fragment, advances it by one. The GET preamble (replacement, identity and replay range) is outside this cursor.

Before publication, adjacent plain text, reasoning or tool input deltas for the same part can be combined. Control events and metadata keep their order. During replay, consecutive plain `text-delta` or `reasoning-delta` parts with the same part ID can arrive merged. Use the saved reply and steering positions to render the timeline. Stream chunk boundaries can change across connections.

Text and reasoning block IDs are scoped to the UI stream. A text part can carry `providerMetadata.riaDisplay.phase` with `commentary` or `final_answer`, including on the closing event. In message history, optional `steps[].phases` entries contain the phase and a half-open `[start, end)` range in UTF-16 units of the step's untrimmed text. These display hints carry no provider replay authority and do not indicate success. Use the turn outcome and the saved message for completion.

The transient `data-turn-steering` part supplies `{ target, open, records }`. While `open` is true, post a strict JSON object containing `target` (the UUID supplied by the service for this turn), `id` (a fresh client UUID for this correction) and `text` (trimmed plain text). The body limit is 32 KiB. One correction allows 1–4,000 UTF-16 code units after trimming. A turn accepts up to eight corrections and 8,000 units in total.

The response contains the steering snapshot in `data`. On the same live target, sending the same ID and text again returns the existing record. A different text for that ID, an obsolete target or an exhausted turn allowance returns `409`. Follow each record from `received` to `applied` or `expired`. Receipt alone does not establish that a model request included the correction. Check execution history for effects already started. Never redirect an uncertain correction to a later turn.

### Decline pending actions

`POST /api/conversations/:id/messages/:messageId/decline` rejects a reply's pending approvals without asking the model to continue. Send `approvals` as the complete list of **approval IDs** shown to the user. A changed set or a competing decision returns `409`. A successful response gives the affected **tool call IDs** in `data.toolCallIds`.

When rejecting to revise the request, include `revising: true` with the approval IDs. This also stops sub-agents associated with the reply. Submit the revised request separately after the refusal succeeds. Older clients can decline with zero bytes or `{}`. Prefer the ID list because a later approval round may reuse the same reply ID.

### Watch the workspace

`GET /api/conversations/live` returns the current count in `data.answering`, including task turns and queued turns. Storage settings use it before restarting to move data or cache.

[`GET /api/conversations/events`](../src/app/api/conversations/events/route.ts) provides server-sent events. Reconcile from current state on reconnect.

| Event | Client action |
| --- | --- |
| `ready` | Refresh the list. Read `answering` (conversation IDs), `version` (workspace identity) and `scheduler` (lists changed since startup). |
| `restored` | Reload the replaced workspace. The event includes `safetyBackupId` and `cleanupFailed`. Keep previous unsent work separate. |
| `turn` | Match `turn-started` and `turn-finished` by `chatId` and `turnId`. Start includes the initial `queued` flag. Later `turn-queued` and `turn-running` events carry only the conversation and source (`chat` or `task`) alongside their type. Finish includes the outcome (`succeeded`, `failed`, `waiting_approval` or `stopped`) and can include an error code. A failure after the question was saved can include its client message ID as `questionId`. When available, `usageId` identifies the same run or plain answer as its usage record. A window that missed the end of the stream can match a failure to the unanswered question or its interrupted reply. A later answer to the same question has its own usage record. |
| `changed` | Apply `readIds` for read receipts. Refresh the list when absent. Release writers for `removedIds` even off screen. Use `archivedAt` timestamps to ignore older archive notices after a restore. |
| `scheduler` | Refresh the affected list, `tasks` or `notices`. |
| `subagent` | Update the matching delegated task. Refresh the conversation's sub-agent list after a missed event. |
| `memory` | Update the memory write notification for the relevant conversation. |
| `model-access` | Refresh model preferences and availability. The event carries an empty object. Read `GET /api/models` for current restrictions. |

Conversation summaries add `answering` (a turn is running in it now, or waiting for a place, whoever started it), `queued` (that turn is waiting for a place) and `unread` (an answer ended there that has not been opened). A conversation's title is written by a model only while it is the placeholder made from its first message. See [Conversation titles](conversation-management.md#conversation-titles). Only the service marks a conversation unread, when a turn ends there other than one stopped by the user.

The newest page from `GET /api/conversations/:id/messages` includes a `readThrough` object with `lastMessageAt` and `messageCount` from the same snapshot as the messages. Older pages omit it. Once the window displays that page, send its `readThrough` with `unread: false` to `PATCH /api/conversations/:id`. The sidebar may already describe a newer reply. Submit other changes separately. If either value has changed, the service returns the current summary without clearing the unread flag. The older `{ "unread": false }` request still marks the conversation read unconditionally.

Message pages, individual messages, run lookups and write receipts use the same [display projection](../src/lib/conversations/message-view.ts). Assistant steps expose visible reasoning, text and ordered tool call IDs. An optional `continuesText: true` keeps prose together across a step with previews or provider-side calls. Interleaved calls can include `callOffsets` in the same UTF-16 coordinates as `phases`, one per call. Without offsets, calls follow the text. A null value indicates unreliable placement, so display the text and pictures separately. The service keeps [native replay data](context-management.md#history-and-reasoning-replay) and request context private. A malformed reserved envelope is rejected on write and displayed as an error on read. If any step fails display validation, the projection omits the entire `steps` field. This filtering leaves the stored replay data intact.

Loading a message page or an individual message can still [migrate legacy media](media-storage.md#existing-messages). The [migration](../src/lib/media/messages.ts) updates the message and its media references together only if the stored content still matches what it read.

A service restart ends live turns. See [restart recovery](execution-history.md#resuming-after-a-restart) for interrupted runs, saved decisions and operations with unknown results.

## Supported detail and memory endpoints

| Endpoint | Supported behavior |
| --- | --- |
| `GET /api/conversations/:id` | Conversation summary: ID, title, timestamps and message count; used by selection restoration |
| `GET /api/conversations/:id/summary` | The summary standing in for earlier turns, as `data` with `summary` and `coveredIds` (identities of the message it ends after, empty when it ends at none); `data` is `null` when there is none, including for an unknown conversation |
| `GET /api/conversations/:id/messages/:messageId` | Message by persisted or client message ID; returns `data` with role, content, status and timestamps; retains private-media migration |
| `GET /api/conversations/:id/runs?runId=...` | Persisted assistant message associated with a server-issued run ID, or `null` when unavailable; verifies run ownership in this conversation and uses private/no-store caching |
| `GET /api/conversations/:id/runs?limit=...` | Execution summaries with optional `messageId` (client message ID when available) for grouping approval continuations; steps include saved bounded `input`/`output` summaries |
| `GET /api/conversations/:id/subagents` | Delegated tasks and reports for this conversation. [Sub-agents](subagents.md) |
| `POST /api/conversations/:id/subagents/:subagentId/stop` | Stops one active child and returns `data.stopped`. A completed child keeps its recorded result. |
| `GET /api/conversations/:id/turn-usage?ids=...` | Aggregates usage across execution stages within the conversation. See [usage below](#model-settings-and-usage). |
| `GET /api/memory?query=...&limit=5` | Relevant knowledge entries (the path keeps its older name); maximum 20, empty query returns an empty list |
| `POST /api/memory` | Upsert a knowledge entry using `key` (1–120 characters), `value` (1–4000) and optional `score` (0–1); returns `201` with `data` |
| `GET /api/memory/document` | MEMORY.md as `data` with `content`, `revision`, `updatedAt`, the notes sorted into `topics`, those not yet sorted in `unsorted`, and whether sorting is `settled` or `organizing` |
| `PATCH /api/memory/document` | Rewords a note, with `revision`, `line` and `text` (1–500 characters); a revision that is out of date returns `409` |
| `POST /api/memory/document?revision=...` | Requests [topic sorting](long-term-memory.md#topics) for the displayed revision. A stale revision returns the latest view without scheduling work. Omitting the revision requests the current one. Concurrent requests share work and an up-to-date list costs no model call. |
| `DELETE /api/memory/document?revision=...&lines=1,2` | Deletes those notes, or everything when `lines` is left out; a revision that is out of date returns `409` |
| `POST /api/retrieval` | Retrieve local memories using JSON `query` (1–2000 characters) and optional `limit` (1–20, default 6); returns `data` |

Reading the document and extracting notes from a conversation never start topic sorting. Editing or deleting notes through this API can refresh affected groups in the background. A group with an edited or removed note can have an empty `title` and `summary` until it is sorted again. The `organizing` flag refers to the returned revision. Poll with `GET` while it is true. If sorting ends with `settled: false`, the notes remain readable and a user can request another attempt.

The knowledge page uses `GET /api/knowledge` with optional `q`, `view` (`all`, `confirmed` or `candidates`), `limit` and `cursor`. Save a named entry with `POST /api/knowledge` using `key`, `value` and optional `score`. `PATCH /api/knowledge/:id` updates the value or confirmation, and `DELETE /api/knowledge/:id` removes the entry. These records are distinct from [long-term memory](long-term-memory.md).

## Files and approvals

Project tools use the selected workspace for directory search, code navigation, multi-file edits and PowerShell. Individual local files can also be read without a workspace. Reads can send content to the model without approval. See [file access](terminal-tools.md#files-outside-the-workspace) for supported formats, edit prerequisites and limits.

| Request | Behavior |
| --- | --- |
| `GET /api/directory-grants` | Lists grants. Use `includeRevoked=true` for former grants. |
| `POST /api/directory-grants` | Grants a folder by `path` and optional `label`. Select it separately using `workspaceGrantId` on `PATCH /api/conversations/:id`. Set that field to `null` to clear the selection. A task owns its conversation's selection. |
| `DELETE /api/directory-grants/:id` | Revokes a grant. There is no separate permission switch for the terminal. |
| `POST /api/directory-grants/reveal` | Resolves `{ grantId, path }` under an active grant for the desktop file manager. |
| `GET /api/conversations/:id/workspace-references` | Accepts `grantId` and `query` to populate the composer's `@` file and folder picker. |
| `GET /api/conversations/:id/local-images/:imageId` | Checks a recorded image and returns preview bytes. With `original=1` it resolves the original path for the desktop app. |
| `GET /api/terminal/sessions/:id` | Reads the state of a command using its session UUID. |
| `PATCH /api/terminal/sessions/:id` | Sends `{ revision, line }` to an interactive command. Pass one line without newline characters or `null` to close input. Check the session before resending uncertain input. |
| `POST /api/terminal/sessions/:id` | Requests a stop with an empty body. Closing the chat reader has no such effect. |

`PATCH /api/conversations/:id` accepts `approvalRule` values `ask`, `acceptEdits`, `auto` and `full`. A task supplies its own rule. `GET /api/approval-preferences` and `PUT /api/approval-preferences` read and set `{ defaultRule }` for new chats.

An approval reply's `reason` allows up to 8,000 characters. For `askUser` it carries the selected labels and any free text as an `answers` array checked against the saved questions. See [checklists and questions](plans-and-questions.md).

### File recovery

`POST /api/conversations/:id/undo` reads checkpoint status and previews or applies
undo or redo for eligible records, for all or chosen files.
New undos apply to writes recorded by the file tools.
`POST /api/conversations/:id/terminal-recovery` accepts `{ runIds, grantId, path, action: "preview" }`
for an observed file in the conversation's current workspace. A ready preview
returns a version, the restore source and selectable text hunks. Confirm with
the same file and run identifiers, `action: "apply"`, the returned `version`
and a nonempty array of unique `hunkIds`. The server computes the replacement
from the checked versions. It accepts no client-supplied patch text.
Text files up to 2 MiB per side can contain both LF and CRLF. Only a recorded
`deleted` observation can offer recreation as a single hunk while the path is
still absent and its parent is valid. Applying it writes the exact source
bytes with new-file permissions.

Preview, apply, undo and redo can return
`history: { action: "undo" | "redo", token: string, recreate: boolean }`.
Send the same `runIds`, `grantId` and `path` with the returned `action` and
`token`. Success returns `undone` or `redone`. Use the latest history for
the next action. A `changed` result invalidates the previous selection or
token. Request a fresh preview. If history cannot be saved, the change is
rolled back and the result is `not-kept`. Checkpoints with source
`terminal-recovery` are separate from reply undo and redo. Only the latest
recovery for each conversation, run, grant and path is eligible.
See [restoring selected changes](terminal-tools.md#restoring-selected-changes-after-a-terminal-command).
`GET`/`PUT /api/checkpoint-preferences` reads and sets the undo storage limit
([Undoing a reply's file changes](terminal-tools.md#undoing-a-replys-file-changes)).
`POST /api/terminal/files/resolve` accepts `{ grantId, path }` and resolves an
existing regular file inside a currently granted folder; the desktop
bridge opens the returned canonical path after a user click. See [Terminal
tools](terminal-tools.md) for observation scope and partial results.
Retired `listLocalFiles`, `readLocalFile`
and `writeLocalFile` IDs are no longer executable catalog entries. Legacy template
selections normalize to the terminal without enabling folder permission. Old
transcripts remain readable; old file-tool approvals cannot execute after upgrade.

## Tasks and notifications

See [Tasks](tasks.md#api) for schedules, run history and the desktop-only notification claim. Claiming a notification changes its delivery state.

- `GET /api/notices` reads notices and the unread count. Supply `includeRead=true` to include read notices. `POST /api/notices` marks all as read.
- `PATCH /api/notices/:id` marks a notice read. `DELETE /api/notices/:id` removes it. Send `If-Match` with the returned `updatedAt` as a quoted ISO timestamp to target that occurrence. An empty `412` response means the precondition failed. Refresh the list before another action.

## Media

`POST /api/image` generates and stores an image. See [media storage](media-storage.md) for input and output limits. The video generation endpoint has been removed. The model catalog and tool list reject `mode=video`.

Media browsing uses `GET /api/media/library` with filtered cursor pagination and `GET /api/media/:id/details` for stored provenance and generation parameters. `POST /api/media/:id/regenerate` requires explicit confirmation, reuses the stored image recipe and creates a new asset without replacing history. For historical videos it returns HTTP 409. Chat retries that would overwrite a video also return 409. `POST /api/media/:id/locate` gives the checked path of an asset's own file for the desktop app to show in File Explorer. See [Media library](media-library.md) for contracts, quotas, legacy limitations and input-reference protection. `GET /api/media` continues to return storage statistics.

## Retrieval behavior

`GET /api/knowledge-folders` lists synced folders. `POST /api/knowledge-folders` accepts `path` and optional `collection`. `POST /api/knowledge-folders/:id/sync` returns `202` when a scan is requested. Check the folder state for completion. `DELETE /api/knowledge-folders/:id` requires a choice between `documents=keep` and `documents=delete`. This choice concerns the imported library copies.

After an OCR failure, send `POST /api/documents/:id/ocr` with an empty body to retry unread pages. [Document knowledge](document-knowledge.md) explains which documents qualify.

Document imports now offer `POST /api/documents/preview` (multipart `file` and optional
`collection`), returning local extraction chunks, notes, `previewHash` and nullable
`base` without saving or calling a model. To confirm via `POST /api/documents`, send
the original file and collection plus `previewHash` and JSON-string `base` together.
The server verifies extraction and the current same-filename revision atomically;
concurrent changes return 409 and require a fresh preview. Direct imports without
these fields remain compatible. Unknown/duplicate upload fields and collection
names over 40 trimmed characters are rejected. Preview has a separate limit of 30 attempts per minute.
Summaries expose `lexicalCurrent` and the semantic index state. Only fresh valid vectors count as indexed.

`POST /api/documents/:id/embeddings` accepts `{ confirm: true, contentHash, modelRef }` for the current document version. One call handles up to 32 chunks. Read `indexed`, `total` and `remaining` from `data` before requesting more. A dimension change requires [separate rebuild confirmation](document-knowledge.md#api-and-validation). Check `indexing` and `embeddingChange` on `GET /api/documents` before resuming.

Assistant template CRUD and conversation snapshot fields are documented in
[Assistant templates](assistant-templates.md). Preview retrieval retains its `data`
array and adds diagnostics; `POST /api/documents/evaluate` supports confirmed,
bounded retrieval/answer evaluation. Optional `judgeAnswers` adds structured
semantic review; `judgeModel` selects an allowed chat model, and per-case
`expectations` specify facts, conditions, exceptions, quantities or conflicts.
Judging requires generated answers and explicit paid-call confirmation; malformed
review results remain failures while preserving answers. See [Document knowledge](document-knowledge.md).

Queries use the runtime's Chinese word segmentation, Unicode compatibility normalization, duplicate removal and a small stop-word list. Word boundaries may vary with the runtime's ICU version. Ranking evaluates scores once and uses deterministic ordering for ties. Unrelated entries cannot rank solely because they are recent or manually weighted.

Entry search compares every confirmed knowledge entry, by keyword and, where a compatible vector exists, by meaning. Nothing is added to a chat request on its own: the model reaches entries and documents through `searchKnowledge`, which merges both. This is keyword/embedding retrieval, not a guarantee of semantic recall.

Imported documents use local BM25 ranking plus optional semantic vectors in SQLite. Extraction and keyword indexing run locally. Background or explicit semantic indexing and queries against compatible vectors may incur provider charges. See [Document knowledge](document-knowledge.md) for endpoints, confirmation, batching and limits. Knowledge-tool results preserve fused document ranking and adjacent evidence before filling remaining slots with confirmed memories and built-in entries. Each document result has `source: "document"` and a versioned `reference` containing document/chunk IDs, filename, excerpt, heading, retrieval method and optional PDF page. Chat streams include server-produced `metadata.documentSources`; persisted assistant messages retain these snapshots and actual citation-link status for history rendering. Source pages require the local workspace credential and do not provide public file URLs.

## Workspace activity reviews

`GET /api/activity/review?period=daily|weekly&timeZone=Asia%2FShanghai` previews
the previous complete calendar period in an IANA time zone. Both query fields
are required; invalid zones, unknown or repeated fields are rejected. The response
contains `data` with UTC `startAt`/`endAt` (start inclusive, end exclusive), local
`startDate`/`endDate`, canonical `timeZone`, `period` and `facts`: fixed event
counts, coverage boundary/completeness, up to 100 source events and the omitted
source count. Preview does not create a conversation or call a model. It can
perform event-retention cleanup under the workspace gate.

`GET /api/activity/events/:id` returns `data` with the retained event, current
source data (or `entity: null` if deleted), and a document viewer link when
applicable. Unknown or expired events return 404. It does not return a historical
copy of the source body. Both endpoints use normal authentication, ownership,
workspace gate and private/no-store responses. See [Workspace reviews](workspace-reviews.md)
for event semantics, coverage, immutable scheduled snapshots and backup rules.

Document searches accept optional exact collection names and return retrieval
method, matched terms and versioned citation snapshots. Bounded current-source
checks use `POST /api/documents/references`; see [Document knowledge](document-knowledge.md)
for status and validation rules. Historical excerpts remain unchanged when
current source text changes or is deleted.

## Tool selection and direct operations

`POST /api/tools/run` accepts tools whose `surface.user.run` is `direct`. `convertDocument` exports stored text. `compactContext` uses a `chatId` and optional `focus` to summarize older conversation history, returning `status` (`compacted` or `nothing`) and an estimated `freedTokens`. Direct execution bypasses a new chat turn. Compaction can still call a model and incur costs. [Execution pipeline](tool-trigger-unified-pipeline.md)

Normal chat builds a catalog for the selected assistant, model and current permissions. Specialized tools and large extension catalogs can [load on demand](extensions.md#loading-tools-on-demand). `POST /api/chat` still accepts the legacy `manualToolsOnly` flag and ignores it.

A user message can carry `metadata.invocation` with one tool and selected Skills. The service checks the chosen tool against the template, model support and current availability before saving the message. If a model call is needed, only the selected tool is offered on the first step. Text from an attached document can already be present in the message. Later steps use normal tool selection. A skipped selection can be recorded as `skippedTool`. An approval continuation does not repeat that selection.

When tools are available, selected Skills supply lookup keys for `readPluginSkill`, including entries outside the catalog budget. Without tools, only the Skills selected for this message supply inline instructions. Community Skills use the installed `SKILL.md`. Their instructions cannot grant tool access or bypass approval. See [plugin packages](plugin-packages.md).

The stream can send transient `data-context-status` parts with `organizing: true` during context preparation and `organizing: false` when that phase ends. Once the stream has started, a later refusal arrives as a stream error.

`GET /api/tools` lists tool availability and surfaces, the `toolCalling` capability and enabled Skills. Application-only tools stay outside the model catalog. Model-only tools cannot be run directly from the composer.

## Model settings and usage

- `GET /api/models` reads preferences and cached availability. `PATCH /api/models` applies one atomic list of field changes against the current values. A conflicting edit returns `409`. Reload and reconcile before resubmitting. `PUT /api/models` replaces editable preferences. Library membership is managed through `/api/models/library`. [Settings contract](model-usage.md#local-api-and-configuration)
- [`POST /api/models/verify`](../src/app/api/models/verify/route.ts) checks one use of a saved model. Confirm the potentially billable sample first. See the [request format](model-usage.md#local-api-and-configuration) and [effects on access](model-usage.md#after-changing-an-api-key).
- [`POST /api/models/gateway`](../src/app/api/models/gateway/route.ts) checks a connection draft in the desktop and test runtimes. The `catalog` action lists models. The `test`, `image`, `edit` and `embedding` actions can incur charges. Check the response body for `error` even on HTTP 200. Testing an unsaved key cannot restore access for a saved credential.
- After a workspace upgrades from a video default, `GET /api/models` includes a read-only `reviewInheritedQueue: true` alongside `data`. Pause older queued messages if the conversation inherited that default. Conversation summaries signal an explicitly retired mode with `queueNeedsReview: true`. Keep both flags out of preference writes.
- `GET /api/usage` accepts a single optional `source` filter. Values are `chat`, `summary`, `scheduled`, `tool`, `memory-extraction`, `memory-topics`, `agent`, `embedding`, `media` and `unattributed`. The response includes limits and the current local-date allowance.
- `GET /api/conversations/:id/turn-usage?ids=...` takes one comma-separated list of 1–101 stage IDs. Each ID contains 1–128 letters, digits, underscores or hyphens. The server deduplicates IDs and reads only stages owned by this conversation. Include linked approval stages when requesting a whole reply. If no matching counters or active execution exist, `data` is `null`.

Check `active` and `pending` before treating a result as settled. `incomplete` signals missing stages or the stored history limit. `missingInput` and `missingOutput` count calls with unknown token counts. `providerUsd` and `configuredUsd` separate reported charges from configured estimates. [Turn usage](model-usage.md#turn-usage) explains how to interpret these totals.

