# Tool readiness

Chat execution details consolidate tool inputs and results, sources and retrieval
diagnostics. Citations, attachments and downloads also appear in chat. When an
action needs approval, its card appears above the composer. Linked approval
continuations share one execution entry. [Approval rules](terminal-tools.md#approval-rules)

## Current scope

RiA has a shared tool registry and execution pipeline for built-in tools, MCP servers and HTTP connectors.

In chat, type `/` to see what you can select. The same tool can have different entry points.

- **Direct operations** run from the composer. Document conversion uses the stored text. Context compaction can call a summary model.
- **Model calls** use the current conversation. Choosing a tool can restrict the first model step, and later steps return to the eligible catalog. A tool-enabled model can also choose a tool on its own.
- **Model-only tools** such as the terminal and the Skill reader are absent from the slash menu. A template can allow a capability and include its companion tools.

A tool can be enabled but absent from the initial model input. Specialized tools and large extension catalogs can [load on demand](extensions.md#loading-tools-on-demand). A task, assistant template or sub-agent may have a narrower set of tools. See [the execution pipeline](tool-trigger-unified-pipeline.md) for the checks applied on each call.

## Implemented capabilities

| Area | Current behavior | Boundaries and documentation |
| --- | --- | --- |
| Knowledge: `searchKnowledge` | Confirmed knowledge entries and documents, local keyword retrieval, optional semantic + BM25 retrieval, collection scope and versioned citations | The document library also offers explicit quality evaluation. Embedding and answer-quality checks may call configured services. [Document knowledge](document-knowledge.md) |
| Long-term memory (`extractMemory`) | The main assistant can request an update to `MEMORY.md`. | Requires an eligible tool-enabled conversation with memory on. [Long-term memory](long-term-memory.md) |
| Knowledge entries (`saveKnowledgeEntry`) | Saves a named fact with its source. If replacing an entry requires approval, the user sees the previous value. A concurrent edit invalidates the proposed replacement. | Requires approval except under Full access. |
| Tasks (`createTask`, `readWorkspaceActivity`) | Schedule a prompt once or on a cron schedule with an IANA time zone. The companion tool reads recorded activity for a day or week. | Creating a task requires approval except under Full access. Scheduled work needs the desktop app running. [Tasks](tasks.md) |
| Web pages (`readWebPage`) | Fetch a page, extract the main text and continue a long read by offset. No search provider is required. | Private addresses require a user-supplied destination. The fetch allows 10 MiB, 30 seconds and 10 redirects. [Reading web pages](web-search-budget-and-quality.md#reading-a-page) |
| Context: `compactContext`, `readConversationHistory` | Summarize older turns from the composer with an optional focus. The model can retrieve earlier messages or inspect authorized recovery evidence. | Compaction can incur model charges. [Context management](context-management.md) · [Recovery](execution-history.md#resuming-after-a-restart) |
| Checklist: `updatePlan` | The current step appears above the composer. Earlier updates can be reviewed in the execution record. | The plan tracks intended work. Check results separately. [Checklists and questions](plans-and-questions.md) |
| Questions: `askUser` | Pauses the turn for 1–3 questions with 2–5 options each | Waits for an answer under every approval rule. Unavailable during unattended task runs and their automatic report turns. [Checklists and questions](plans-and-questions.md) |
| Search: `webSearch` | [Routes](../src/tools/definitions/search-route.ts) through the selected chat provider for supported DeepSeek, OpenRouter, OpenAI and Anthropic models. The model chooses a result count. | A fallback to another provider cannot redirect the lookup. Provider limits and run budgets apply without a separate RiA result-count quota. A skipped search differs from a completed search with zero results. [Search and citations](web-search-budget-and-quality.md) |
| Documents: `readDocument`, `convertDocument` | Reads stored extracted text in bounded ranges; exports Markdown, TXT, HTML or DOCX | Knowledge document details integrate copy editing, preview and export; import supports PDF/DOCX/Markdown/TXT. Chat PDF/DOCX attachments are parsed without automatic knowledge import. [Document processing](document-processor.md) · [Chat attachments](media-storage.md#pdf-and-word-in-chat) |
| PowerShell: `runTerminalCommand`, `readTerminalLog`, `checkTerminalCommand`, `stopTerminalCommand` | Run a command, inspect retained output, wait for readiness or exit, and stop it. Background commands can outlive the reply. | Select a granted workspace. Interactive input is available to the main chat only. [Terminal limits](terminal-tools.md#authority-and-limits) |
| Workspace inspection: `listProjectDirectory`, `searchProjectFiles`, `readProjectFile`, `navigateProjectCode`, `readProjectDiff` | Search the selected folder, follow code references, inspect changes and read text, PDF pages, images or spreadsheet ranges. | Reads follow the current grant and delegated directory. Image results require a compatible model. [Project files](terminal-tools.md#project-file-tools) |
| Workspace changes: `editProjectFile`, `editProjectFiles`, `organizeProjectFile` | Propose changes and check the outcome for each path. Review retained versions before undoing or redoing an edit. | Organization follows command approvals. A batch can have partial results. [File changes](terminal-tools.md#files-changed-by-a-reply) |
| Individual files: `findExternalProjectFiles`, `readExternalProjectFile`, `editExternalProjectFile`, `organizeExternalProjectFile` | Each recursive filename search outside the workspace requires one-time confirmation of the folder and name. Reading a file by path can send content directly to the model under every approval rule. | Main interactive chat only, with or without a workspace. Reading a file gives no directory grant. Edits and organization have separate checks. [Individual files](terminal-tools.md#files-outside-the-workspace) |
| External tools | Configure a Streamable HTTP or desktop stdio MCP server or an HTTP connector. Detect, select and enable its tools. | Calls follow the conversation's approval rule. Large catalogs support [on-demand loading](extensions.md#loading-tools-on-demand). |
| Sub-agents: `runSubagent`, `checkSubagents`, `analyzeReport` | Delegate foreground or background work with a brief, summary or scoped snapshot. Read reports, check progress and [verify calculations](subagents.md#checking-a-calculation). | Read-only by default. A directory restriction requires read-only access and limits which parent context the child can receive. A child cannot grant itself approval. [Sub-agents](subagents.md#choosing-permissions) |
| Pictures: `generateImage` | Makes a picture with the default image model and displays it in the answer. The media ID lets the model edit it later. A visual inspection requires an actual image in the tool result. | Requires a default image model and its provider's API key. Runs under full access or when the reviewer confirms the user's latest message asks for a picture. Otherwise it waits for approval. Scheduled calls use the background cost allowance. Available only to the main chat model. [Pictures made in chat](media-library.md#pictures-made-in-chat) |
| Skills: `readPluginSkill` | Read instructions and reference files on demand using a bounded catalog or a selection from the slash menu. | Without tools, ordinary chat receives only instructions from Skills selected for that message. Installation runs no scripts and grants no file permissions. [Plugin packages](plugin-packages.md) |

## Shared execution contract

- Each execution step records its kind, state and timing. For tool calls, it can also store the tool name, call ID, a bounded summary of the input and output, and an error code. [Execution records](execution-history.md) retain these summaries when full results are unavailable.
- A built-in specification owns the schema and surfaces. A typed handler adds preparation, execution and output policy. Built-ins and connectors resolve through the same registry. [Pipeline](tool-trigger-unified-pipeline.md)
- Availability, template scope, workspace identity and approval are separate checks. A missing optional service can produce a controlled skip. Check the result before treating an operation as completed.
- The scheduler can overlap independent reads and orders conflicting writes. A failed change can prevent dependent calls in that step. [Concurrent calls](tool-trigger-unified-pipeline.md#concurrent-calls)
- New interactive runs have no fixed step or failure cap. Repeated work can trigger a progress reminder or a final response with tools disabled. Timeouts on individual operations, unattended limits and model budgets still apply.
- Steering or stopping can interrupt pending work. Inspect [execution records](execution-history.md) for completed or uncertain effects before starting again. Interrupted writes and old approvals are never replayed automatically.
- Disabling a plugin/connection blocks subsequent calls and invalidates approvals. Uninstall removes owned configuration while retaining unrelated connections and historical results. Portable restore keeps local declarations but disables them. [Persistence](plugin-packages.md#persistence-and-api)

## How a tool's description is written

Use the opening sentence to describe the result. The discovery catalog can show only a short summary. For a tool that requires judgment, explain when it helps and when another approach is appropriate. Use examples to illustrate a decision, without depending on exact wording in a request.

Describe required inputs, important limits, approvals and the meaning of partial or failed output. Keep operational tools focused on the contract. Verify changes with the affected [server tests and optional model evaluations](testing.md).

## Discovery and installation

**Settings → Extensions → Discover extensions** searches the official MCP Registry and opens connection drafts. Results scroll in a bounded panel with cursor loading. Users still configure credentials, detect tools, select and enable them.

**Settings → Extensions → Plugin marketplace → Discover skills** searches skills.sh, previews supported snapshots and installs disabled packages. RiA packages can also combine Skill instructions with MCP/HTTP configuration through validated `.ria-plugin.json` imports. Browsing and installation do not execute business tools.

Arbitrary Claude/DSH plugin runtimes, executable Skill scripts, automatic plugin updates/rollback and generalized external-runtime installation remain unsupported. Market discovery is not compatibility certification.

## Verification and remaining acceptance

The repository includes contract, server/SQLite, browser and desktop coverage for these paths. Relevant suites include:

| Contract | Regression coverage |
| --- | --- |
| Shared tools, schemas and route behavior | `tests/server/tool-contracts.test.ts`, `tests/server/tool-http.test.ts` |
| Scheduling, discovery and progress | `tests/server/tool-schedule.test.ts`, `tests/server/tool-directory.test.ts`, `tests/server/extension-tool-loading.test.ts`, `tests/server/repeated-tools.test.ts` |
| Search availability, provider changes and spending limits | [Hosted search](../tests/server/hosted-search.test.ts), [search failover](../tests/server/search-failover.test.ts), [tool admission](../tests/server/tool-admission.test.ts) |
| Documents and attachments | `tests/server/document-processor.test.ts`, `tests/e2e/document-processor.spec.ts`, `tests/e2e/chat-documents.spec.ts` |
| Connectors and Registry discovery | `tests/server/extensions.test.ts`, `tests/server/extension-registry.test.ts`, `tests/e2e/extensions.spec.ts`, `tests/e2e/extension-discovery.spec.ts` |
| Plugin lifecycle and Skill snapshots | `tests/server/plugin-packages.test.ts`, `tests/server/skill-marketplace.test.ts`, `tests/e2e/plugin-packages.spec.ts`, `tests/e2e/skill-marketplace.spec.ts` |
| Web pages, checklists and questions | `tests/server/web-page.test.ts`, `tests/server/plan-and-ask.test.ts`, `tests/e2e/plan-and-questions.spec.ts` |
| Terminal approvals and process lifecycle | `tests/server/terminal.test.ts`, `tests/server/terminal-background.test.ts`, `tests/desktop/terminal-migration.test.ts`, `tests/e2e/terminal.spec.ts` |

See [testing](testing.md) for fixture boundaries and how to run each suite. Local results must be distinguished from actual CI runs, live-service compatibility and real-model answer quality.

Before release, validate representative configured Skills/connectors with their real prerequisites, review results against real documents, and complete installation/upgrade and native behavior checks for the actual MSI. Follow [Windows release acceptance](windows-release-acceptance.md); a successful package build does not fill manual acceptance results.

## Models that cannot call tools

A chat model without tool calling can answer directly. It cannot search your knowledge base, run commands, edit files, create tasks or invoke extensions. The [chat notice](../src/features/chat/tool-less-model-notice.tsx) explains these limits and offers to change models unless the assistant template fixes the model. Confirmation applies for the window's session. A tool-enabled template asks separately. A template with no tools skips the notice.

The composer can still offer direct operations such as context compaction,
which can use an internal model. Use the slash menu to select one or more
Skills for the current message. Only selected instructions are included.
Community Skills supply their installed `SKILL.md`. Additional reference
files and steps requiring tools remain unavailable. The workspace picker is hidden when the model cannot call tools. A request already waiting for approval cannot
be approved, because either answer continues the turn. Its card offers to change the model, after
which it is answered as usual, or to give the request up: that records it as rejected without
running it or calling the model, and the conversation goes on from the next message.
The system prompt tells the model that tool calls are unavailable.
