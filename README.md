# RiA

**English** · [简体中文](README.zh-CN.md)

**A local-first AI agent for your Windows desktop. It reads and changes files in your workspace, runs commands, and checks the results with tools you control.**

![RiA answering a question from the user's own documents, with citations](docs/images/en/chat.png)

RiA keeps your chats, documents, memory and settings on your PC. Connect OpenRouter, DeepSeek, OpenAI or Anthropic for chat. OpenRouter and OpenAI also provide image and embedding models. You can add [custom gateways](docs/model-catalog.md#supported-connections) in desktop settings. [What leaves your computer](#privacy)

Windows x64 · [Package version 0.1.29](package.json) · [Get started](#get-started) · [Documentation](docs/README.md) · [Releases](https://github.com/SorryM4ker446/RiA/releases)

This guide describes the current source tree. Installed versions may differ.

## Guide work in progress

While RiA is working, use **Steer** to change the current reply, **Queue** to save a separate request for later, or **Stop** to interrupt the run. Here, a correction narrows a travel reminder to deadlines and late claims. The translation waits in the queue.

![RiA applying a correction mid-reply while a translation request waits above the composer](docs/images/en/steering.png)

- Follow reasoning, tool calls and each correction in order in the same reply. Check whether each correction reached the model. Stopping expires pending corrections, but queued messages can still send. Review any actions already started.
- Switch conversations while work continues. The desktop app keeps drafts, queued messages and pending submissions per conversation. After reconnecting, check any unconfirmed send before trying it again.
- Expand **Execution records** to inspect the steps, sources, sub-agent reports, token totals and known cost of a reply. The ring beside the composer shows the latest recorded or estimated context usage.

[Conversations](docs/conversation-management.md) · [Execution records](docs/execution-history.md) · [Turn usage](docs/model-usage.md#turn-usage)

## Tools, one keystroke away

![The slash menu with tools for reading documents, searching knowledge and creating tasks](docs/images/en/slash-menu.png)

Type `/` to pick a tool, Skill or assistant template. The model can also choose tools and load additional definitions on demand. Ask it to search your knowledge base, convert a document to Word, read a web page or schedule a recurring task.

For a project, choose a workspace and type `@` to reference a file or folder. RiA can search files, navigate TypeScript code, edit across files, run PowerShell commands in the background and check their logs. Follow the checklist and answer questions as the work progresses.

The assistant can delegate a review or another independent task in the foreground or background. A sub-agent starts read-only with a brief. The assistant can also share a focused summary or a filtered snapshot of the conversation. The selected context grants no extra access. Steering asks sub-agents on the current plan to stop. The assistant can delegate again with updated instructions.

[Tools](docs/tool-readiness.md) · [Checklists and questions](docs/plans-and-questions.md) · [Sub-agent context](docs/subagents.md#choosing-context) · [Assistant templates](docs/assistant-templates.md)

## Control what runs

![An approval card comparing the current and proposed hours for the finance desk](docs/images/en/approval.png)

Choose an approval rule for each conversation. **Ask** pauses for edits, file organization, commands and extension calls. **Accept edits** allows text edits directly. **Auto** also reviews file organization, commands and extension calls to decide when to ask. **Full access** runs actions directly within configured permissions.

**File reads can send content to the model without approval**, even under Ask. Supported individual files can be read outside the workspace or with no folder selected. PowerShell requires a granted workspace and runs with your Windows account's permissions. The working folder is not a sandbox.

Review file changes by reply and undo or redo eligible changes while their versions are available. [Approval rules](docs/terminal-tools.md#approval-rules) · [Individual files](docs/terminal-tools.md#files-outside-the-workspace) · [Undo and redo](docs/terminal-tools.md#undoing-a-replys-file-changes)

## Ask your own documents

![Imported documents grouped by topic in the knowledge library](docs/images/en/knowledge.png)

Import PDF, Word, Markdown or text files, preview the extracted text and organize documents by topic. Sync a folder to pick up changes. Local OCR can read scanned PDF pages. Short facts such as addresses and definitions can go in knowledge entries.

Local keyword search works immediately. Choose an embedding model to add semantic search. RiA indexes chunks in batches and can reuse unchanged chunks when a document changes. Chat keeps the cited excerpt. Opening the source shows the current document and flags changes since the citation. [Knowledge library](docs/document-knowledge.md) · [Document processing](docs/document-processor.md)

## Keep context across turns

![Long-term memory sorted into topics under Settings, Your RiA](docs/images/en/memory.png)

Turn on long-term memory in a conversation to let RiA record durable preferences and project details in **MEMORY.md**. Browse, edit or delete notes under **Settings → Your RiA**.

Within one long conversation, RiA can summarize earlier turns as the context fills up. You can also start compaction from `/` and specify what to preserve. The model can look up original messages when it needs details. [Long-term memory](docs/long-term-memory.md) · [Context management](docs/context-management.md)

## Your models, your keys

![My models with chat, image and embedding models from OpenRouter](docs/images/en/models.png)

Search for a provider, add models from its catalog and choose defaults for each type of work. A chat model without tool support can still answer in text. You can configure a fallback and choose an **Internal sub-agent model** for summaries and approval reviews.

Changing a key keeps your library and defaults. RiA refreshes the relevant directories. If a provider refuses access, the affected selection pauses. [Verify access](docs/model-usage.md#after-changing-an-api-key) sends one potentially billable sample after confirmation.

Check usage by request or by reply. Totals include calls made by delegated tasks and distinguish provider charges, estimates and unknown costs. Independent background indexing appears in usage history. [Models and usage](docs/model-usage.md)

## Extend it

- **Community Skills** from skills.sh supply instructions and reference files on demand. Installing a Skill gives it no file permissions and runs no scripts.
- **MCP servers and HTTP APIs** can be configured manually. Discover MCP servers in the official MCP Registry or connect via Streamable HTTP or local stdio. Calls follow the conversation's approval rule. [Connections](docs/extensions.md)
- **RiA plugin packages** (`.ria-plugin.json`) combine Skills and connections in one installation. [Plugins](docs/plugin-packages.md)

## More in the box

| Feature | What you can do |
| --- | --- |
| Chat | Streaming answers, highlighted code, formulas, Mermaid diagrams and image, PDF or Word attachments. Search, tag, archive and export conversations and track unread replies. [Conversations](docs/conversation-management.md) |
| Media | Generate and edit images with OpenRouter or OpenAI. View, play and download older videos in the private media library. [Media library](docs/media-library.md) |
| Tasks | Run a prompt once or on a schedule in its own conversation. Schedule backups or reminders separately, and choose which notifications to receive. [Tasks](docs/tasks.md) |
| Desktop | Tray, global hotkey, command palette (**Ctrl+K**), notifications when an answer or a task finishes, in-app updates, light and dark themes, Chinese and English interface. [Desktop](docs/desktop.md) |
| Your data | Backup and restore, storage cleanup, backups as a scheduled task, workspace reviews, and moving the data or the cache to another drive. [Backups](docs/workspace-backups.md) · [Storage](docs/media-storage.md) · [Data location](docs/data-location.md) |

![The same conversation in the light theme](docs/images/en/chat-light.png)

<sub>Captured in the RiA 0.1.28 development build for Windows using Electron, sample data and simulated model responses.</sub>

## Get started

1. On Windows x64, download `RiA-Setup-<version>-x64.exe` from [Releases](https://github.com/SorryM4ker446/RiA/releases) for the RiA installer, or choose `RiA-<version>-x64.msi` for Windows Installer. To build them locally, see [Build an installer](#build-an-installer).
2. Open **Settings → API keys** and select a provider. Enter its key, save and restart the local service. For images or embeddings, choose OpenRouter, OpenAI or a compatible custom connection.
3. In **Settings → Models**, add models to **My models** and choose a default chat model. Pick one that supports tool calling for file operations, on-demand Skill references and knowledge search in chat. Add an embedding model for semantic search.
4. Use **Workspace permissions** to grant a folder, then select it as the conversation’s workspace above the composer. Type `/` to choose tools, or import documents under **Knowledge** to make them available for search across chats.

History, local keyword search and scheduled backups work without a model service. Tasks run while RiA is open, including in the tray.

## Privacy

The installed desktop app stores workspace data under `%APPDATA%\RiA\data` by default. You can move data and cache separately under **Settings → Storage**. Desktop API keys use OS-backed encryption. Portable backups exclude configured API keys, local access credentials and the desktop draft and queue database. **Backups are unencrypted** and can contain secrets pasted into messages or documents.

Model requests can include chat history, attachments, file excerpts, memory, instructions and tool results. Choosing an embedding model allows background indexing to send document passages, surrounding context and knowledge entries to that provider. Web searches, page reads and connectors contact their respective services. Review your model, extension and folder settings before working with sensitive data. [API security](docs/api-security.md) · [Backups](docs/workspace-backups.md)

## Development

RiA uses Electron, Next.js, the Vercel AI SDK, Prisma and SQLite. The Windows x64 workflows use Node.js **24.9.0** and npm **11.19.1**.

```powershell
npx --yes npm@11.19.1 ci
npm run db:generate
node node_modules/electron/install.js
npm run desktop:dev
```

Electron manages the local Next.js service. Configure keys in the desktop settings. `npm run dev` runs the shared interface in a browser. Both development modes default to `.desktop-data/dev/app.db`. After dependency changes, run `npx --yes npm@11.19.1 audit --audit-level=low`. See [project structure](docs/project-structure.md), [local API contracts](docs/local-api.md) and [model catalog maintenance](docs/model-catalog.md).

### Build an installer

```powershell
npm run desktop:make
npm run desktop:setup
```

The first command provisions the pinned WiX tools when needed and builds the MSI. The second uses the Windows .NET Framework compiler to wrap that verified MSI in the offline setup program. To change the version before a release, run `npm run desktop:version` and update the package version in both READMEs.

| Command | Output |
| --- | --- |
| `npm run desktop:build` | Verified standalone runtime in `.desktop-runtime/` |
| `npm run desktop:package` | Unpacked application in `out/RiA-win32-x64/` |
| `npm run desktop:make` | MSI and verification metadata in `out/make/wix/x64/` |
| `npm run desktop:setup` | RiA Setup EXE and SHA-256 in the same directory |

The installer lets you choose the program directory. Workspace data is kept apart from it, by default under `%APPDATA%\RiA\data`. A manually started release workflow builds a draft GitHub release with a signed update manifest, and installed copies offer published releases in Settings. Windows code signing is not configured. See [desktop development and release](docs/desktop.md) and [Windows release acceptance](docs/windows-release-acceptance.md).

Turning off automatic checks affects optional updates only. Installed copies still check the [minimum supported version](docs/desktop.md#in-app-updates) at startup, every six hours and on resume when overdue. Below that version you can **Update now** or **Quit RiA**. A verified requirement saved on this device still applies offline.

### Validation

Install Chromium before the first browser run. `npm test` covers types, lint, schema drift, server and desktop modules, diagnostics and Chromium end-to-end tests.

```powershell
npx playwright install chromium
npm test
```

Run the local database checks and real Electron window checks separately in this order.

```powershell
npm run test:db
npm run desktop:build
npm run test:desktop:smoke
npm run test:desktop:window:e2e
```

Default regression tests use isolated data and simulated services. Live model evaluations are opt-in and may incur charges. Installation, upgrades and rollback need separate Windows acceptance. See [testing](docs/testing.md) and [CI validation](docs/ci-validation.md).

### Upgrading older workspaces

For an older account-based database, start with the read-only `npm run workspace:status` and `npm run workspace:inventory` commands. When several accounts own data, choose which one to carry forward. See [workspace upgrade and recovery](docs/workspace-upgrade.md) for snapshots and restore instructions.

### Project layout

The [architecture guide](docs/README.md#architecture) traces a message from the desktop window to storage. [Agent architecture](docs/agent-architecture.md) shows how chat, scheduled prompts and delegated work share execution logic.

| Path | Responsibility |
| --- | --- |
| `electron/` | Main process, preload bridge, settings, migrations and desktop security |
| `src/app/` | Pages and local API route handlers |
| `src/features/` | Interface grouped by feature |
| `src/lib/chat/` | Requests, context, compaction, streaming and persistence |
| `src/lib/agent/` | Shared step policy, execution checks, tool scheduling and run records |
| `src/lib/agents/` | Internal model jobs, delegation, child context and reports |
| `src/lib/ai/`, `src/lib/models/` | AI SDK client, provider adapters, model selection and usage |
| `src/lib/scheduler/` | Scheduled jobs, prompt runs, backups and reminders |
| `src/lib/documents/` | Extraction, chunking, indexing and hybrid retrieval |
| `src/lib/knowledge/` | Knowledge entries and their search |
| `src/lib/memory/` | Long-term memory (MEMORY.md) and its topics |
| `src/tools/` | Tool specifications, discovery, approvals and execution |
| `src/lib/plugins/`, `src/lib/extensions/` | Plugin packages, Skills, MCP/HTTP connections and Registry discovery |
| `src/db/` | Prisma schema and SQLite migrations |
| `scripts/` | Development, migration, packaging and validation utilities |
| `tests/` | Server, browser and desktop regression tests |

## License

RiA is licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`). The project also offers earlier versions under the same license to the extent it holds the necessary rights. Existing MIT permissions remain valid. See [NOTICE.txt](NOTICE.txt) for the scope of this grant and third-party notices.

For an official Windows build distributed under GPL-3.0-only, follow the source code link in the [release](https://github.com/SorryM4ker446/RiA/releases) matching your version. The archive includes the build scripts. After installation, look for `LICENSE` and `NOTICE.txt` in `app-<version>/resources/` under the installation directory.
