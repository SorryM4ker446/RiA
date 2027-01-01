# Tool discovery and execution

RiA separates three decisions. Which tools are configured for this conversation? Which definitions fit the current model step? Can this particular operation still run? Each decision uses the same tool specification. Permission to execute depends on the current request and its target.

## Entry points

| Entry point | Trigger | Contract |
| --- | --- | --- |
| A direct operation in the composer | `manual` | [POST /api/tools/run](../src/app/api/tools/run/route.ts) requires `surface.user.run` set to `direct`. The request carries `tool`, `input` and an optional `chatId`. The route checks the conversation and template when supplied and returns `{ tool, data }`. |
| A chat tool call | `auto` | The model provides arguments. A tool selected through `/` can restrict the first step. Later steps resume normal discovery. A selected Skill supplies instructions and grants no additional access. |
| A task or delegated call | `auto` | The caller narrows the eligible catalog for unattended work or [delegation](subagents.md). Model input and execution both respect that scope. |

`convertDocument` supports both direct and model calls. `compactContext` is a direct operation only, though it can use an internal model. The direct route enforces its own rate limit and calls the shared executor without reserving an agent run step. A template, slash selection or successful discovery never substitutes for an approval.

## Where to make a change

| Responsibility | Source |
| --- | --- |
| Declare the built-in ID, schema, modes, surfaces, description and approval category | [specs.ts](../src/tools/specs.ts) and [workspace-specs.ts](../src/tools/workspace-specs.ts) |
| Decide which companion tools a template includes | [template-access.ts](../src/tools/template-access.ts) |
| List tools and current availability without loading execution handlers | [directory.ts](../src/tools/directory.ts) |
| Bind a typed implementation to its specification and resolve executable descriptors | [implement.ts](../src/tools/implement.ts), [builtins.ts](../src/tools/builtins.ts) and [registry.ts](../src/tools/registry.ts) |
| Decide which eligible definitions to send to the model on this step | [deferred.ts](../src/tools/deferred.ts) and [tool-definitions.ts](../src/lib/chat/tool-definitions.ts) |
| Prepare model calls, handle approval and execute both entry points | [execution.ts](../src/tools/execution.ts) and [approval rules](../src/lib/approvals/rules.ts) |
| Order operations with shared effects | [model-schedule.ts](../src/tools/model-schedule.ts), [file-access.ts](../src/tools/file-access.ts) and [tool-schedule.ts](../src/lib/agent/tool-schedule.ts) |
| Choose model input, expose tools and recognize repeated work | [model-step.ts](../src/lib/agent/model-step.ts), [step-harness.ts](../src/lib/agent/step-harness.ts) and [model-progress.ts](../src/tools/model-progress.ts) |
| Decide whether a reply has enough evidence | [answer-harness.ts](../src/lib/chat/answer-harness.ts) and [finish-reason.ts](../src/lib/chat/finish-reason.ts) |
| Check execution scope, cancellation and budget | [run-permission.ts](../src/lib/agent/run-permission.ts), [model-runtime.ts](../src/lib/agent/model-runtime.ts) and [tool-runtime.ts](../src/lib/agent/tool-runtime.ts) |
| Reserve and settle steps, read past executions | [runs.ts](../src/lib/agent/runs.ts) and [run-history.ts](../src/lib/agent/run-history.ts) |

The [chat and delegated loops](agent-architecture.md#entry-points) use the same step policy and execution checks. Scheduled prompts enter through chat. The policy receives the available tools, history, model capabilities and access to resources such as images. It can propose a smaller input or request a final answer. The Runtime decides whether work may start and owns each tool reservation until settlement. A successful execution can still leave the [user's goal unverified](agent-architecture.md#interpreting-a-result).

## From the catalog to a result

1. **Build the eligible catalog.** `createModelTools` applies model availability, the assistant snapshot, memory and task settings and any delegated scope. The parent captures the eligible tools, including extension revisions, before the step's context budget narrows the list.
2. **Fit the step.** Large extension catalogs and groups of specialized built-ins can load through `findExtensionTools`. Previously loaded names come from retained tool results. After those results are summarized, the model may need to look a tool up again. Only definitions sent on the step count toward its input. [Loading tools on demand](extensions.md#loading-tools-on-demand)
3. **Prepare the decision.** A tool can bind a target before [automatic review](terminal-tools.md#auto) or user approval. On [resumption](agent-architecture.md#following-a-reply-through-approval), the [chat loop](../src/lib/chat/stream.ts) checks that each approved tool remains available and runs its `verifyApproval` hook where defined. The [store](../src/lib/chat/store.ts) matches the saved name, input, call ID and approval ID before claiming the decision once. A serialized review cannot authorize another call.
4. **Dispatch.** The tool scheduler orders conflicting calls by their declared effects. Direct and model calls use `executeRegisteredTool` to validate input, check availability and applicable workspace scope, apply optional `prepareInput`, validate the prepared input and reserve any declared result budget. The runtime checks cancellation and steering before starting the handler.
5. **Return evidence.** A chat call can keep a bounded execution record and give the model a separate output selected for its context. A refused or skipped operation must remain distinguishable from a successful empty result. If an action had already started before interruption, check [execution history](execution-history.md) before repeating it.

## Concurrent calls

Input previews can appear as the arguments arrive. RiA waits for a complete response before submitting local actions for approval or execution. It uses the provider's call order even if the arguments of a later call finish first. A truncated batch, a missing tool name, conflicting call identities or a missing completion receipt prevents the entire batch from running. A complete call with invalid fields still goes through the usual per-tool validation.

For a recorded run, [`beginToolStep`](../src/lib/agent/tool-runtime.ts) reserves one step through input preparation and any wait for a provider. A search can spend two [model attempts](model-usage.md#call-attribution-and-admission) on planning and lookup while using one tool step. File checks run outside the database transaction. Before dispatch, [`executionRefusal`](../src/lib/agent/run-permission.ts) checks the applicable delegated scope, approval rule and run allowance against the same database snapshot. Knowledge writes, scheduled task creation and sub-agent handoff repeat the applicable checks in the transaction that records the change. A background child that has already started retains its own cancellation signal and shares the parent's budget.

Independent reads can overlap. A write to a file or directory conflicts with overlapping reads and writes, including operations in other conversations in the same local service. A waiting writer takes precedence over later conflicting readers. Other resources are scoped to the model loop and can use a key to distinguish targets. Undeclared access defaults to exclusive within that loop. Control operations can still stop work.

A rejected, cancelled or failed write can block later dependent calls in the same model step. For example, if a move fails, a later edit that depends on the destination must not run against an unrelated file already there. A fresh step can inspect the result and choose another action. The queue tracks declared effects only. A PowerShell command still runs with the Windows user's permissions.

## Repeating an action

For tools with an approval category, [`createModelTools`](../src/tools/execution.ts) tracks actions from the start of dispatch. It compares the tool name and [normalized input](../src/lib/chat/tool-outcome.ts), ignoring the call ID, JSON key order and review metadata. This protects against an automatic retry returning the same write under a new ID.

- An ordinary repeat on the same model after a confirmed automatic action follows the configured rule. A terminal exit with a known nonzero code is an observed result, even though the command failed.
- After a model request is retried, a different model takes over, or the action's result or execution record is uncertain, repeating that action needs explicit confirmation even under **Full access**. A child records it in [`notRun`](subagents.md#execution-and-reporting).
- Within the same reply, `resumeActions` restores these checks from the server's saved tool records. A user's approval or refusal applies to one proposal. Another matching proposal needs a new decision. For a skipped action, an explicit `actionModel: null` marks a skip before dispatch. A missing field on an older receipt leaves dispatch uncertain.

After a restart, [recovery evidence](../src/lib/chat/restart-evidence.ts) can flag a possible match using a shortened record. Inspect the target before approving a repeat. [Progress reminders](terminal-tools.md#continuing-work) separately help the model recognize stalled work.

## Verification

Run the focused server tests after installing dependencies and generating Prisma.

```powershell
node --import ./tests/helpers/register-typescript.ts --test tests/server/tool-contracts.test.ts tests/server/tool-directory.test.ts tests/server/tool-http.test.ts tests/server/tool-schedule.test.ts tests/server/extension-tool-loading.test.ts tests/server/repeated-tools.test.ts
```

For changes to permissions or side effects, check [queued operations](../tests/server/tool-admission.test.ts), [review scope and reuse](../tests/server/auto-review.test.ts) and [batch order and repeated writes](../tests/server/gateway-tool-execution.test.ts). Compare a normal same-model repeat with a new call ID after a retry, a lost receipt and an approval continuation. Verify both the saved decision and the number of actual executions. See [testing](testing.md) for broader checks.

