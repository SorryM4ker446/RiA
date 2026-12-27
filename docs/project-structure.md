# Project structure and runtime model

## 1. What this is

RiA is a local-first Windows desktop agent for one person. Electron owns the native window, the local service and the desktop profile. Next.js serves the interface and business APIs. Provider requests can include messages, memory, documents, tool results and attachments. PowerShell commands run with the Windows user's permissions. Review the [file access rules](terminal-tools.md#approval-rules) before choosing an approval mode.

A local session credential protects a single workspace. There are no user accounts or tenant boundaries. See [local access and security](api-security.md) and the [documentation index](README.md).

## 2. Three runtimes

The desktop app, browser development server and automated tests share application code.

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
  agent/            Execution records, delegated scope, tool scheduling and progress checks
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
  chat-storage.ts, chat-storage-worker.ts  Durable drafts, queues and pending submissions
  legacy-chat-storage.ts  Recovery from previous local storage origins
  desktop-handoff.ts  Coordination of desktop operations that require restart or exit
  desktop-presence.ts  The tray, the global shortcut and bringing the window forward
  desktop-updates.ts   Looking for, announcing and installing updates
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
| `directory_grants`, `file_checkpoints` | Machine-local access and file recovery records. See [file recovery](terminal-tools.md#files-changed-by-a-reply). |
| `memory_documents`, `memories` | Long-term notes and searchable knowledge entries respectively. |
| `knowledge_documents`, `document_chunks`, `document_chunk_search`, `document_vector_batches` | Extracted text, lexical search and incremental semantic indexing. Synced folders also retain local source associations. |
| `media_assets`, `message_media`, `media_generation_inputs` | Private media metadata and references. Media bytes live on disk. |
| `scheduled_jobs`, `scheduled_runs`, `app_notices`, `workspace_events`, `workspace_reviews` | Schedules, results, notifications and local activity evidence. |

Desktop drafts, queued messages and unconfirmed submissions live in `config/chat-storage.db`, managed by the Electron main process. The renderer uses a browser storage adapter during web development. A data move carries the desktop database. A portable restore changes the workspace version, keeping old unsent work separate. See [data location](data-location.md) and [backup contents](workspace-backups.md).

## 5. From a submission to a saved reply

1. The renderer tracks each conversation independently in [conversation-session.ts](../src/features/chat/conversation-session.ts). It keeps the pending submission until a write receipt or saved-history check resolves it. Reconnecting to a stream and confirming a write are separate operations.
2. [Proxy](../src/proxy.ts) checks local API requests and blocks the retired public video path. `POST /api/chat` bypasses the proxy body clone. The protected handler checks request security and workspace ownership before parsing. [API security](api-security.md) lists byte limits and exceptions.
3. [Live turns](../src/lib/chat/live-turns.ts) owns the active turn for a conversation. It handles attachment, steering and targeted cancellation. Closing a reader can leave the service working. A service restart ends in-memory execution.
4. The model request fits instructions, history, available tools and output space to the selected model. See [context management](context-management.md), [tool execution](tool-trigger-unified-pipeline.md) and [sub-agent handoffs](subagents.md#choosing-context).
5. [Chat persistence](../src/lib/chat/store.ts) protects changes to saved history and approval decisions. Successful report delivery is recorded with the message that carries it. The service uses a single Prisma connection for the application database. Long-running model and tool work happens outside the final database transaction.
6. The renderer reconciles saved messages with the stream and conversation events. A failure after streaming starts can arrive in the stream. Check [local API contracts](local-api.md#running-turns-and-conversation-events) and [restart recovery](execution-history.md#resuming-after-a-restart) before repeating a write.

## 6. Upgrades and data safety

Older account-based databases need an inventory, a verified snapshot and an ownership decision before conversion. See [workspace upgrades](workspace-upgrade.md). Normal schema migrations, a portable restore and a Windows installer rollback have different recovery paths. See [Windows release acceptance](windows-release-acceptance.md).

## 7. Test layers

| Layer | Location | Covers |
| --- | --- | --- |
| Server | `tests/server/` | Route handlers, SQLite, temporary folders and deterministic model responses |
| Shared interface | `tests/e2e/` with [Chromium configuration](../playwright.config.ts) | Shared browser workflows against a local service |
| Desktop modules | `tests/desktop/` | Electron lifecycle, storage, migrations, packaging and installer logic |
| Electron window | [Desktop configuration](../playwright.desktop.config.ts) and [smoke runner](../electron/smoke-run.ts) | Isolated real-window scenarios, performance measurements and smoke checks with their own entry points |
| Harness | `tests/harness/` | Test tooling, isolation and failure diagnostics |

[Local testing](testing.md) explains prerequisites and opt-in evaluations. [CI validation](ci-validation.md) lists the checks selected by each workflow.

## 8. File conventions

- Feature-related code goes in `src/features/<feature>/`. A module used by a feature's own page lives with that feature, even when another page reuses it.
- Interface copy goes in the locale catalogs under `src/lib/locale/`, with the same key in both languages.
- Route handlers stay in `src/app/api/*`; heavier logic moves down into `src/lib`.
- Model ids live in `src/config/model.ts` for the legacy list. The runtime catalog is discovered from providers.
- Shared infrastructure used only by the server goes in `src/lib/server/*`.
- A `page.tsx` owns state and rendering only. Encoding and pure functions move out.
