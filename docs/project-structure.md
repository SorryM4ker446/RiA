# Project structure and runtime model

## 1. What this is

RiA is a local-first Windows desktop agent for one person. Electron owns the native window, the local service and the desktop profile. Next.js serves the interface and business APIs. Provider requests can include messages, memory, documents, tool results and attachments. PowerShell commands run with the Windows user's permissions. Review the [file access rules](terminal-tools.md#approval-rules) before choosing an approval mode.

A local session credential protects a single workspace. There are no user accounts or tenant boundaries. See [local access and security](api-security.md) and the [documentation index](README.md).

### Desktop processes and data paths

When you send a chat message, the renderer asks Electron to keep a pending copy and submits the message to the local service over HTTP. The two writes go to separate databases.

```mermaid
flowchart TD
    ui["Chat renderer"] -->|Preload and IPC| main["Electron main process"]
    ui -->|Local HTTP| service["Local Next.js service"]
    main --> drafts[("chat-storage.db")]
    service --> app[("app.db")]
    service --> providers["Model providers"]
    service --> tools["Tools and extensions"]
```

The [main process](../electron/main.ts) resolves the data location and runs migrations before starting the [local service](../electron/local-service.ts). The service runs the agent loop, calls [model providers](model-catalog.md#provider-integration) and dispatches [tools](tool-trigger-unified-pipeline.md). The renderer can reconnect to a live turn after a reload. Restarting the service ends in-memory execution.

## 2. Three runtimes

`APP_RUNTIME` identifies the environment hosting the application. The [agent Runtime](agent-architecture.md) drives model and tool execution inside the service. The desktop app, browser development server and automated tests share this code.

| Runtime | `APP_RUNTIME` | Started by | Data location |
| --- | --- | --- | --- |
| Local development server | `web` (default) | `npm run dev` | `.desktop-data/dev/` |
| Desktop application | `desktop` | `npm run desktop:dev` / installed build | `.desktop-data/dev/` during development and `%APPDATA%\RiA\data\` by default after installation. [Moving data](data-location.md) keeps a junction at the original location. |
| Automated tests | `test` or an isolated desktop profile | Playwright / Node Test | `.desktop-data/test/<run>/` or a system temporary directory |

The application database uses the same SQLite migrations in each runtime. Browser and desktop development share the default data root. Automated checks isolate their data and can use the production desktop window under a test profile. See [testing](testing.md).

## 3. What lives where

```
src/app/            App Router pages and API routes
src/app/api/        Business endpoints (all need the local credential except /api/health and /api/local-access)
src/app/globals.css CSS entry point, importing Tailwind layers and feature styles in order
src/app/styles/     Theme, motion, desktop shell and feature styles, including chat/ and settings/
src/components/     Shared interface pieces
  ui/               Reusable UI primitives
  layout/           Application shell, title bar, page header and toolbar
  chat/, knowledge/, media/  Shared Markdown, attachment, media and citation views
src/config/         Baseline for the legacy curated model list, used by scripts and tests
src/db/             Prisma schema and SQLite migrations
src/features/       Client modules grouped by feature: assistants, chat, commands, conversations,
                    document-processor, extensions, knowledge, media, models, settings, tasks, updates
  chat/             The chat page. Each conversation is a session (conversation-session.ts: its messages, message box,
                    queue, notices and history); use-chat-state.ts composes the page from use-active-session,
                    use-composer and use-message-actions; composer.tsx and message-renderer.tsx draw it
src/lib/            Shared infrastructure
  activity/         Workspace events and local fact reviews
  agent/            Shared model and tool execution, step policy, run budgets and execution records
  agents/           Internal model jobs, task sub-agents, context handoff and report delivery
  ai/               AI SDK client and message encoding
  approvals/        Per-conversation action rules and model review
  assistants/       Default and custom assistant templates
  backups/          Archive, import, restore and retention
  chat/             Request validation, context, live turns, streaming and persistence
  checkpoints/      Retained file versions, reply undo and redo, terminal recovery
  conversations/    Conversation queries, changes and export
  documents/        Extraction, index and retrieval
  document-processor/ Editable extraction snapshots and on-demand Markdown/TXT/HTML/DOCX exports
  extensions/       Machine-local MCP/HTTP connections, encrypted credentials and lifecycle
  knowledge/        Knowledge entries and their retrieval
  locale/           Interface copy (Chinese and English catalogs) and lookup helpers
  local/            Local workspace identity
  local-files/      User-granted directories: path safety, grants and their limits
  media/            Private media storage, generation and migration
  memory/           MEMORY.md, extraction and topic organization
  models/           Provider adapters, dynamic catalogs, my models, availability, preferences and usage
  plugins/          Plugin packages, the bundled catalog and the skills.sh marketplace
  project-files/    File reads, search, navigation, diffs, edits and file organization
  scheduler/        Tasks: schedules (cron), claiming, the runner, run history and notices
  server/           Request boundary: security, quotas, body size, errors
  settings/         Settings overlay sections and their addresses
  terminal/         PowerShell runtime, permissions, logs and file-change tracking
  ui/, utils/       Small client helpers (list removal without layout jumps, class-name merging)
  web/              Public-page retrieval and outbound connection handling
  *.ts              Client hooks and helpers used across features (use-*.ts, clipboard, downloads)
src/tools/          Shared specifications, tool discovery, approval binding and execution
src/types/          Ambient type declarations (the desktop bridge)
electron/           Desktop main process: window, service lifecycle, encrypted settings, migrations
  main.ts           Start-up and the application's own events
  runtime-state.ts  What the main process's parts share while it runs (the window, the service, the logger, the tray)
  local-service.ts  Launching, supervising and restarting the local Next.js service
  main-window.ts    The application window: where it opens, how it closes, what it reports
  preload.ts        The desktop operations exposed to the renderer
  chat-storage.ts, chat-storage-worker.ts  Durable drafts, queues and pending submissions
  legacy-chat-storage.ts  Recovery from previous local storage origins
  desktop-handoff.ts  Coordination of desktop operations that require restart or exit
  desktop-presence.ts  The tray, the global shortcut and bringing the window forward
  desktop-updates.ts   Startup and scheduled version checks, notifications and installer launch
  update-manifest.ts   Signed release metadata and minimum version validation shared with release scripts
  required-update-window.ts  Isolated update and quit choices before or during workspace use
  ipc-handlers.ts   What the page may ask of the shell, each request checked to come from the app's page
  smoke-run.ts      The checks a desktop smoke run makes against the real window and service
scripts/            Local database, build, packaging and verification scripts
tests/              Browser (e2e), server, desktop and harness regression tests, with shared helpers and fixtures
docs/               Feature, operations and testing documentation; docs/examples holds importable plugin examples
```

## 4. Data ownership

The [Prisma schema](../src/db/schema.prisma) describes the application database, `app.db`. Important relationships include the following.

| Data | Ownership and lifetime |
| --- | --- |
| `chats`, `messages`, `chat_tags` | Saved conversation branches, approvals and applied corrections. A chat can link to several execution stages for one reply. |
| `agent_runs`, `agent_steps`, `subagent_runs`, `background_terminal_commands` | Execution evidence, child reports, context decisions and command outcomes. A service restart can interrupt live work. |
| `model_requests`, `turn_usage`, `model_call_days` | Individual attempts, per-stage totals and daily allowances. They have [different retention and restore rules](model-usage.md#turn-usage). |
| `account_preferences`, `model_catalog_snapshots`, `model_context_calibrations` | The model library and defaults travel with a [portable backup](workspace-backups.md). [Access decisions](../src/lib/models/access.ts) use a separate preference row tied to the local credential revision. Catalog snapshots and calibration inform selection and request sizing. [Electron](../electron/settings.ts) keeps provider keys outside these tables. |
| `directory_grants`, `file_checkpoints` | Machine-local access and file recovery records. See [file recovery](terminal-tools.md#files-changed-by-a-reply). |
| `memory_documents`, `memories` | Long-term notes and searchable knowledge entries respectively. |
| `knowledge_documents`, `document_chunks`, `document_chunk_search`, `document_vector_batches` | Extracted text, lexical search and incremental semantic indexing. Synced folders also retain local source associations. |
| `media_assets`, `message_media`, `media_generation_inputs` | Private media metadata and references. Media bytes live on disk. |
| `scheduled_jobs`, `scheduled_runs`, `app_notices`, `workspace_events`, `workspace_reviews` | Schedules, results, notifications and local activity evidence. |

### Two stores for a desktop conversation

| Question | Write path | What a successful write establishes |
| --- | --- | --- |
| Can the window recover unsent work? | [Renderer storage adapter](../src/features/chat/chat-storage.ts) → [preload bridge](../electron/preload.ts) → [IPC handlers](../electron/ipc-handlers.ts) → [desktop store](../electron/chat-storage.ts) | Electron keeps drafts, queued messages and pending submissions in `config/chat-storage.db` across window reloads and service port changes. |
| Has the service saved the message? | [Chat client](../src/features/chat/api-client.ts) → [`POST /api/chat`](../src/app/api/chat/route.ts) → [chat persistence](../src/lib/chat/persistence.ts) → [message store](../src/lib/chat/store.ts) | The user message is in `app.db`. The assistant reply has a separate write and can still fail. |

Browser development uses a browser storage adapter for unsent work. On desktop, a [data move](data-location.md) carries both databases. A [portable restore](workspace-backups.md) changes the workspace version and keeps older unsent work in the desktop store for separate review.

## 5. From a submission to a saved reply

1. **Keep a pending copy.** Each [conversation session](../src/features/chat/conversation-session.ts) records a new submission with its client message ID before sending it.
2. **Validate the request.** [Proxy](../src/proxy.ts) checks local API requests and blocks the retired public video path. `POST /api/chat` bypasses the proxy body clone. The [route](../src/app/api/chat/route.ts) checks request security and workspace ownership before parsing. [API security](api-security.md) lists byte limits and exceptions.
3. **Check for a saved submission.** The route can replay a receipt for a matching saved submission. For new work, the [live turn registry](../src/lib/chat/live-turns.ts) manages one active turn per conversation, including stream attachment, steering and targeted cancellation.
4. **Run the agent.** [Turn preparation](../src/lib/chat/turn.ts) and the [streaming loop](../src/lib/chat/stream.ts) fit instructions, history, available tools and output space to the selected model. [Agent architecture](agent-architecture.md) shows how scheduled prompts and delegated tasks reuse the execution logic. See also [context management](context-management.md) and [sub-agent handoffs](subagents.md#choosing-context).
5. **Save the reply.** Model and tool work happens outside the final transaction. The [message store](../src/lib/chat/store.ts) commits the answer, successful run and any held report receipts [together](execution-history.md#saving-a-reply). [History responses](../src/lib/conversations/message-view.ts) expose display steps while the service keeps native replay data for later requests.
6. **Reconcile the result.** The renderer combines streamed output, conversation events and saved history. A failure can arrive after streaming begins. [Reconnect to a live turn](local-api.md#reconnect-steer-or-stop) or [check restart recovery](execution-history.md#resuming-after-a-restart) before repeating an action.

**If the connection drops after Send**, check which write succeeded. A `data-submission-saved` event confirms the user message and lets the renderer release the pending copy. If the event was lost, the [submission lookup](local-api.md#running-turns-and-conversation-events) uses the conversation and client message IDs. If the lookup also fails, the session keeps the copy for a later history check without automatically resending it. The reply can still be in progress.

## 6. Upgrades and data safety

Older account-based databases need an inventory, a verified snapshot and an ownership decision before conversion. See [workspace upgrades](workspace-upgrade.md). Normal schema migrations, a portable restore and a Windows installer rollback have different recovery paths. See [Windows release acceptance](windows-release-acceptance.md).

## 7. Test layers

| Layer | Location | Covers |
| --- | --- | --- |
| Server | `tests/server/` | Route handlers, SQLite, temporary folders and deterministic model responses |
| Shared interface | `tests/e2e/` with [Chromium configuration](../playwright.config.ts) | Shared browser workflows against a local service |
| Desktop modules | `tests/desktop/` | Electron lifecycle, storage, migrations, packaging and installer logic |
| Electron window | [Desktop configuration](../playwright.desktop.config.ts) and [smoke runner](../electron/smoke-run.ts) | Isolated real-window scenarios, performance measurements and smoke checks with their own entry points |
| Test harness | `tests/harness/` | Test tooling, isolation and failure diagnostics. [Agent step policy tests](../tests/server/step-harness.test.ts) run in the server suite. |

[Local testing](testing.md) explains prerequisites and opt-in evaluations. [CI validation](ci-validation.md) lists the checks selected by each workflow.

## 8. File conventions

- Feature-related code goes in `src/features/<feature>/`. A module used by a feature's own page lives with that feature, even when another page reuses it.
- Interface copy goes in the locale catalogs under `src/lib/locale/`, with the same key in both languages.
- Route handlers stay in `src/app/api/*`; heavier logic moves down into `src/lib`.
- Model ids live in `src/config/model.ts` for the legacy list. The runtime catalog is discovered from providers.
- Shared infrastructure used only by the server goes in `src/lib/server/*`.
- A `page.tsx` owns state and rendering only. Encoding and pure functions move out.
