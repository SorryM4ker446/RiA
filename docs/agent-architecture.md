# Agent architecture

RiA runs model and tool work in the [local service](project-structure.md#desktop-processes-and-data-paths). To trace a reply, first identify who started the work and who consumes the result. A scheduled prompt follows the chat loop. A delegated task gets its own loop and returns a report to its parent.

## Entry points

The solid arrows trace execution. The dotted arrows show which parts both loops reuse. Each loop creates its own instances.

```mermaid
flowchart TD
    user["Interactive chat<br/>POST /api/chat"] --> turn["answerChatRequest"]
    task["Scheduled prompt<br/>runUnattendedTurn"] --> turn
    turn --> chat["Chat loop<br/>streamText"]
    chat --> reply["Saved reply"]
    chat -->|runSubagent| child["Delegated loop<br/>generateText"]
    child --> report["Child report"]
    chat -.-> shared["Step policy and<br/>execution checks"]
    child -.-> shared
```

- **Interactive chat.** The [chat route](../src/app/api/chat/route.ts) can return a receipt for an already saved submission. For new work, [`holdTurn`](../src/lib/chat/live-turns.ts) reserves the conversation and [`answerChatRequest`](../src/lib/chat/turn.ts) prepares the request, history and tools. [`streamChatResponse`](../src/lib/chat/stream.ts) coordinates the model loop, live output, [steering](conversation-management.md#changing-a-task-while-it-runs) and the final save.
- **Scheduled prompt.** The [scheduler](../src/lib/scheduler/runner.ts) owns the task run. Its [unattended caller](../src/lib/chat/unattended.ts) waits for the conversation, acquires the turn, checks for pending approval and reads the latest history. It awaits the chat result directly, so the run can finish without an open window. A single task run can include follow-up turns for background reports. Backups and reminders have separate handlers. See [Tasks](tasks.md#while-ria-is-running).
- **Delegated task.** The [`runSubagent` tool](../src/tools/builtins.ts) starts a child through the [sub-agent registry](../src/lib/agents/subagents.ts). [`runTaskAgent`](../src/lib/agents/task.ts) works with a scoped handoff and returns a report, including actions it could not run. A foreground caller waits for the result. A background report can reach a later turn through [report continuation](../src/lib/agents/subagent-continuation.ts). See [foreground and background work](subagents.md#foreground-and-background).

[Internal model jobs](../src/lib/agents/internal.ts) such as summarization and Auto review run without a tool loop. The caller supplies the input, checks the result and can veto a second attempt. A confirmed [access refusal](model-usage.md#after-changing-an-api-key) stops the job from switching to the main model.

With [direct invocation](tool-trigger-unified-pipeline.md#entry-points), the user selects the tool. The tool can still call a model. For example, [`compactContext`](../src/lib/chat/compaction.ts) can use a model to summarize earlier messages.

## What the loops share

The model decides how to pursue the request. The **Harness** prepares the inputs and assesses progress from the evidence available at each step. The **Runtime** drives each loop, controls what can start or continue and records the outcome. Chat and delegated tasks create separate instances of `createStepHarness` and `createModelRuntime`. They share the following sequence through the AI SDK callbacks.

1. **Prepare the step.** In `prepareStep`, the [step target](../src/lib/agent/model-step.ts) projects images and reasoning for the active model. [Step context](../src/lib/chat/step-context.ts) fits the prompt and asks the [step policy](../src/lib/agent/step-harness.ts) to select tools against the history that survives compaction. The SDK selection, tool definitions counted in the [request budget](context-management.md#request-budgets) and summary prefix must agree.
2. **Admit each attempt.** [Model execution](../src/lib/agent/model-runtime.ts) checks cancellation, scope and the [run allowance](../src/lib/agent/run-permission.ts) before submission. One SDK step can involve multiple provider attempts. A retry needs fresh permission.
3. **Dispatch proposals.** One response can propose several tools. [Tool execution](../src/tools/execution.ts) checks arguments, scope and approval separately for each call. In a recorded run, [`beginToolStep`](../src/lib/agent/tool-runtime.ts) reserves a step once and rechecks it after waits. See [concurrent calls](tool-trigger-unified-pipeline.md#concurrent-calls).
4. **Decide whether to continue.** `onStepFinish` counts the SDK step once. [Progress checks](../src/tools/model-progress.ts) can restrict the next response to a final answer. `stopWhen` ends that loop after the restricted response or when the Runtime refuses further work. The [chat answer policy](../src/lib/chat/answer-harness.ts) also handles steering, approval results and incoming reports.

A correction during a text answer can start another SDK stream within the same reply. It gets a fresh tool registry and keeps the same Runtime, including its count of completed steps. This lets a revised request use tools again without resetting its allowance.

[New runs](../src/lib/agent/run-budget.ts) have no fixed step or failure ceiling. For a stored step limit, the continuation check uses the larger of the executor's completed SDK steps and the run's recorded tool steps.

### Where to make a change

Both loops run inside the same service, so they can import shared policies and checks directly from `src/lib/agent/`. For a change to tool selection after context compaction, start with the step policy and verify both callers. Keep the chat stream and child report handling in their respective loops. Chat accepts corrections while streaming. A child works within its delegated scope and lists actions requiring user approval in `notRun`.

Changes to [`chat/stream.ts`](../src/lib/chat/stream.ts) can affect interactive chat and scheduled prompts. The child runs its own `generateText` loop, but the parent supplies its tool scope, context and compaction allowance. When those inputs change, verify the [handoff](../src/lib/agents/task-handoff.ts) and the child's behavior too. For changes at the AI SDK boundary, also check the [provider integration](model-catalog.md#provider-integration).

### Provider, Harness and Runtime boundaries

The [adapter](../src/lib/models/providers/types.ts) translates provider responses, tool fragments, errors and usage. Validating a tool call establishes what the provider proposed. Authorization still belongs to the execution path.

[Model calls](../src/lib/models/observe-language.ts) handle retry and [fallback](model-usage.md#optional-fallback). Each attempt goes through [admission](../src/lib/models/call-controls.ts) and a [connection check](../src/lib/models/access.ts) before submission. A model switch refits the prompt for the new target while retaining the tools already offered for that step. An oversized input rejected before output can be [refitted once](context-management.md#fitting-a-model-step), with permission checked before and after the refit. After output begins, even hidden reasoning or a partial tool call prevents a late context error from triggering that resend.

A model slot belongs to a call. The [turn context](../src/lib/agent/turn-context.ts) collects [queue and retry notifications](../src/lib/models/call-context.ts) from nested calls. The turn stays queued until its last wait ends. A late notification cannot change a later turn in the same conversation. [Boundary tests](../tests/server/execution-boundaries.test.ts) check which dependencies these layers actually load.

The chat view uses [display fields](../src/lib/ai/message-steps.ts) and [reasoning labels](../src/lib/models/reasoning-display.ts). The [history API](../src/lib/conversations/message-view.ts) exposes only public step fields. [History preparation](context-management.md#history-and-reasoning-replay) filters private data on a copy so approval and recovery can still use the saved record. Verify live display, saved history and the next request independently.

## Following a reply through approval

One visible reply can span several turns and execution records. Consider a file edit that needs approval.

1. **Request.** The live turn owns the stream and cancellation signal. For a tool-enabled turn, [turn preparation](../src/lib/chat/turn.ts) starts an `agent_runs` record. A turn with tools disabled can have [model usage](model-usage.md#turn-usage) without a run record. One model step can propose several operations. Each operation admitted for execution in a run reserves its own [`agent_steps` record](../src/lib/agent/runs.ts).
2. **Wait.** The [stream relay](../src/lib/chat/stream.ts) holds back approval requests until the assistant message and completed run commit together. The turn returns `waiting_approval` and the run can show `succeeded`. The proposed edit has yet to run. A failed save cannot expose a usable approval.
3. **Resume.** A new turn fits the prompt and checks the approved inputs before claiming the decision. The [message store](../src/lib/chat/store.ts) checks the saved action, history revision and tail in the claim. A stale or competing claim fails. Dispatch rechecks access. [Chat persistence](../src/lib/chat/persistence.ts) links both run IDs to the same reply so a review can follow the action across the approval boundary.
4. **Check the effect.** An edit may have taken effect even if its receipt was lost. Check the recorded action and the current file before repeating it. [Restart recovery](execution-history.md#resuming-after-a-restart) distinguishes an interrupted approval from an operation with an unknown result.

A delegated child has its own ID, cancellation signal and progress. Its tool work draws on the launching run's allowance. After the parent succeeds, only a matching [live background child](../src/lib/agents/live-subagents.ts) can continue under that run. A stored `running` row alone cannot restart it.

## Interpreting a result

[`TurnExecution`](../src/lib/chat/turn-result.ts) exposes a response stream and a separate promise for the turn result. [`holdTurn`](../src/lib/chat/live-turns.ts) drains the stream even if a reader leaves. It uses the executor's result to publish `turn-finished` because the SDK can finish generating before the database rejects a write. Once final settlement starts, a late stop cannot undo that write. [Reconnect to the live turn](local-api.md#reconnect-steer-or-stop) or inspect [saved history](execution-history.md) before submitting again.

[Answer classification](../src/lib/chat/finish-reason.ts) separates two questions.

- **How did execution end?** `outcome` can be `succeeded`, `failed`, `waiting_approval` or `stopped`.
- **What does the evidence establish?** `completion.delivery` can still be `unverified` or `blocked` when execution succeeded. For example, a command can exit successfully while the requested output file remains unchecked. `reported` describes RiA's assessment of the available evidence. The contents of a deliverable can still require independent review.

The model can describe the scope of the requested result. RiA checks that description against the receipts available in the reply.

- A checklist tracks progress. A text reply can stand on its own. Workspace files named in `updatePlan.deliverables` need producer evidence. Omitting that field on a progress update keeps the previous list. A revised request can replace the list or clear it with `null`.
- A search marked `exampleOnly` can stop after a matching source read. The search record still shows the open cursor. Exhaustive results and claims of absence require an uninterrupted walk with no skipped or unavailable files.
- A successful foreground probe can reference a failed probe through `alternativeTo`. The two runs need the same workspace authorization, ordered timestamps and complete snapshots without file changes. The original failure remains visible. The alternative establishes neither a repair nor permission to retry.
- A command can name its output files in `deliverables`. The activity view keeps all observed changes, including possible concurrent edits. Each declared output needs a matching change and a subsequent read or validation of its current version. Background exits retain the declared list for later checks, including after a restart. A snapshot alone cannot identify the writer or verify content quality.
- `analyzeReport.verify` compares a candidate with a calculation. `exactReply` requests the stricter transcript check when the user asks for a single verbatim result. For other replies, a comparable value can appear alongside explanation or sources. The check cannot establish the meaning of prose or the correctness of a combined answer.
- A completed scan can resolve a preceding error when the recorded steps establish a correction of the same query. A change of filters, an intervening user update or incomplete step history breaks the link. The original calls stay in the transcript.
- Replaying a background report already received in the same reply preserves the consecutive failure count. New reports and user revisions allow the agent to reassess. A successful child cannot clear a different child's failure, even with the same brief.

For scheduled prompts, a [follow-up report](../src/lib/chat/unattended.ts) can resolve a wait for a child. Other gaps in earlier turns still require evidence. If the final turn succeeds with `blocked` or `unverified` delivery, the [scheduler](../src/lib/scheduler/runner.ts) records the task as `unverified`.

For regression coverage, follow the behavior into [turn ownership](../tests/server/live-turns.test.ts), [step policy](../tests/server/step-harness.test.ts), [execution permissions](../tests/server/agent-budget.test.ts), [delivery evidence](../tests/server/turn-delivery.test.ts) or [restart recovery](../tests/server/restart-recovery.test.ts). [Testing](testing.md#where-things-are-covered) maps these checks to broader workflows.
