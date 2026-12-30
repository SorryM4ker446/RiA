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

[Internal model jobs](../src/lib/agents/internal.ts) such as summarization have their own input and response contracts. With [direct invocation](tool-trigger-unified-pipeline.md#entry-points), the user selects the tool. The tool can still call a model. For example, [`compactContext`](../src/lib/chat/compaction.ts) can use a model to summarize earlier messages.

## What the loops share

The **Runtime** drives the loop and owns execution state. The **Harness** prepares the model's inputs and checks the evidence returned by tools. Both `stream.ts` and `task.ts` call `createModelRuntime` and `createStepHarness`. The Runtime can call the Harness directly to select tools before a step. Offering a tool to the model grants no permission to execute it.

| Decision | Where to look |
| --- | --- |
| What should the model do next? | The model chooses an approach from the current instructions, evidence and available tools. The [step policy](../src/lib/agent/step-harness.ts) selects tool definitions, tracks [progress](../src/tools/model-progress.ts) and can limit the next response to a final answer. The [chat answer policy](../src/lib/chat/answer-harness.ts) also accounts for revised instructions, approvals and new reports. |
| What will the model actually receive? | The [step target](../src/lib/agent/model-step.ts) adapts images and reasoning history to the active model. [Step context](../src/lib/chat/step-context.ts) fits that input and the offered tools into the [request budget](context-management.md#request-budgets). A [fallback model](model-usage.md#optional-fallback) may have different capabilities and limits. |
| May another model call start? | [Model execution](../src/lib/agent/model-runtime.ts) tracks completed SDK steps, cancellation and the first refusal. It consults [execution permissions](../src/lib/agent/run-permission.ts). If a provider rejects an oversized prompt, the Runtime can fit the input again and resend once, rechecking permission before and after refitting. |
| May this operation run? | [Tool execution](../src/tools/execution.ts) validates arguments and enforces scope and approvals. For a recorded run, [`beginToolStep`](../src/lib/agent/tool-runtime.ts) reserves one step through preparation, waiting and dispatch. The tool performs the operation and returns its result. See [concurrent calls](tool-trigger-unified-pipeline.md#concurrent-calls). |

For example, after a failed file read the model can choose a different file. The Harness can use the failure to guide the next step. The Runtime and tool must still check access to the new target. To test the guidance, supply the failure as evidence. To test enforcement, exercise a change of target.

### Where to make a change

Both loops run inside the same service, so they can import shared policies and checks directly from `src/lib/agent/`. For a change to tool selection after context compaction, start with the step policy and verify both callers. Keep the chat stream and child report handling in their respective loops. Chat accepts corrections while streaming. A child works within its delegated scope and lists actions requiring user approval in `notRun`.

Changes to [`chat/stream.ts`](../src/lib/chat/stream.ts) can affect interactive chat and scheduled prompts. The child runs its own `generateText` loop, but the parent supplies its tool scope, context and compaction allowance. When those inputs change, verify the [handoff](../src/lib/agents/task-handoff.ts) and the child's behavior too. For changes at the AI SDK boundary, also check the [provider integration](model-catalog.md#provider-integration).

## Following a reply through approval

One visible reply can span several turns and execution records. Consider a file edit that needs approval.

1. **Request.** The live turn owns the stream and cancellation signal. For a tool-enabled turn, [turn preparation](../src/lib/chat/turn.ts) starts an `agent_runs` record. A turn with tools disabled can have [model usage](model-usage.md#turn-usage) without a run record. One model step can propose several operations. Each operation admitted for execution in a run reserves its own [`agent_steps` record](../src/lib/agent/runs.ts).
2. **Wait.** RiA saves the pending action with the assistant message. The turn returns `waiting_approval`. Its run can show `succeeded` because RiA saved the approval request successfully. The proposed edit has yet to run.
3. **Resume.** A new turn validates the response against the saved action. The [message store](../src/lib/chat/store.ts) claims the pending decision once. The execution path rechecks access before dispatch. [Chat persistence](../src/lib/chat/persistence.ts) links the earlier and current run IDs to the same reply, so a later review can follow the action across the approval boundary.
4. **Check the effect.** An edit may have taken effect even if its receipt was lost. Check the recorded action and the current file before repeating it. [Restart recovery](execution-history.md#resuming-after-a-restart) distinguishes an interrupted approval from an operation with an unknown result.

A delegated child has its own ID, cancellation signal and progress. Its tool work draws on the launching run's allowance. After the parent succeeds, only a matching [live background child](../src/lib/agents/live-subagents.ts) can continue under that run. A stored `running` row alone cannot restart it.

## Interpreting a result

[`TurnExecution`](../src/lib/chat/turn-result.ts) exposes a response stream and a separate promise for the turn result. A reader can disconnect while the service keeps working. [Reconnect to the live turn](local-api.md#reconnect-steer-or-stop) or inspect [saved history](execution-history.md) before submitting again.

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
