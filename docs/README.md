# RiA documentation

[English quick start](../README.md#get-started) · [简体中文快速上手](../README.zh-CN.md#开始使用)

These guides follow the current source tree. RiA runs as a Windows desktop application. For a particular installed version, use the documentation at its release tag.

## Use RiA

| Goal | Start here |
| --- | --- |
| Choose a model and understand the bill | [Model settings and usage](model-usage.md) covers defaults, fallbacks, limits and [cost per reply](model-usage.md#turn-usage). |
| Change direction during a reply | [Conversations](conversation-management.md) covers steering, queueing, stopping, recovery, search and export. [Execution history](execution-history.md) shows which actions actually ran. |
| Follow a multi-step task | [Plans and questions](plans-and-questions.md) explains when RiA waits for input. [Sub-agents](subagents.md) covers delegated context, scope and background reports. |
| Control what the assistant remembers | [Context management](context-management.md) covers summaries and earlier messages in one conversation. [Long-term memory](long-term-memory.md) covers notes used across conversations. |
| Work on local files | [Terminal and file tools](terminal-tools.md) covers [approval rules](terminal-tools.md#approval-rules), individual files, workspace instructions, PowerShell, diffs and recovery. |
| Reuse instructions or add tools | [Assistant templates](assistant-templates.md), [available tools](tool-readiness.md), [MCP and HTTP connections](extensions.md) and [plugin packages and Skills](plugin-packages.md) |
| Find evidence in documents or on the web | [Knowledge library](document-knowledge.md) covers import, synced folders, indexing and citations. See also [document conversion](document-processor.md) and [web search and page reading](web-search-budget-and-quality.md). |
| Use attachments and generated media | [Media storage](media-storage.md) covers upload and cleanup. [Media library](media-library.md) covers generation, references and reuse. |
| Schedule work | [Tasks](tasks.md) explains launch conditions, approvals and notifications. [Workspace reviews](workspace-reviews.md) describes the recorded activity a review can use. |

## Maintain a workspace

- [Data and cache locations](data-location.md) explains what moves to another drive and what stays on the machine.
- [Portable backups and restore](workspace-backups.md) lists included data, exclusions and the safety copy created before replacement.
- [Workspace upgrades](workspace-upgrade.md) covers older databases, ownership choices and recovery.
- [Local access and security](api-security.md) documents the session boundary, request limits and error responses.

## Architecture

Start with the [desktop process diagram](project-structure.md#desktop-processes-and-data-paths) and [source tree](project-structure.md#3-what-lives-where). Then follow the behavior you plan to change.

| Question | Reading path |
| --- | --- |
| What survives a reload or a lost connection? | [Drafts and saved messages](project-structure.md#two-stores-for-a-desktop-conversation) → [submission and reply](project-structure.md#5-from-a-submission-to-a-saved-reply) → [save transaction](execution-history.md#saving-a-reply) → [restart recovery](execution-history.md#resuming-after-a-restart) |
| Which callers share the agent loop? | [Chat, scheduled prompts and sub-agents](agent-architecture.md#entry-points) → [Runtime and Harness responsibilities](agent-architecture.md#what-the-loops-share) → [execution and delivery](agent-architecture.md#interpreting-a-result) |
| What reaches the model on each step? | [Request budgets](context-management.md#request-budgets) → [history and reasoning replay](context-management.md#history-and-reasoning-replay) → [fitting a step](context-management.md#fitting-a-model-step) |
| Why did a tool run, wait or stop? | [Discovery and dispatch](tool-trigger-unified-pipeline.md#from-the-catalog-to-a-result) → [approval and resumption](agent-architecture.md#following-a-reply-through-approval) → [repeated actions](tool-trigger-unified-pipeline.md#repeating-an-action) |
| What can a child do and how does its result return? | [Context](subagents.md#choosing-context) → [permissions](subagents.md#choosing-permissions) → [background reports](subagents.md#foreground-and-background) |
| Where does a provider change take effect? | [Provider integration](model-catalog.md#provider-integration) → [access and routing](model-catalog.md#availability-and-routing) → [fallback](model-usage.md#optional-fallback) → [call attribution](model-usage.md#call-attribution-and-admission) |

## Develop and verify

| Task | Guide |
| --- | --- |
| Run the desktop app | [Desktop development](desktop.md) |
| Integrate with the local service | [Local API](local-api.md) including submission receipts, stream reconnection, steering and workspace replacement |
| Add or change a tool | [Tool execution pipeline](tool-trigger-unified-pipeline.md) and [tool capabilities and checks](tool-readiness.md) |
| Maintain provider metadata | [Model catalog](model-catalog.md) |
| Choose validation for a change | [Test coverage by area](testing.md#where-things-are-covered), [integration checks](testing.md#integration-checks), [Electron window tests](testing.md#electron-window-tests) and [GitHub Actions](ci-validation.md) |
| Package and check a Windows release | [Build and updates](desktop.md) and [Windows release acceptance](windows-release-acceptance.md) |
