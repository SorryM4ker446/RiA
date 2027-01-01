# Sub-agents

RiA uses internal model calls for application tasks and lets the chat model delegate independent work. Open a delegated task's card to see its status, context choice, current activity and final report. You can stop the task from its card.

| | Internal sub-agents | Task sub-agents |
| --- | --- | --- |
| Started by | RiA itself, around a turn | The model, with the `runSubagent` tool, when it judges the work suits one; the composer does not offer it |
| Work | Approval review under Auto, context and task summaries, long-term memory, [result counts for legacy search calls](web-search-budget-and-quality.md#limits-and-failure-handling) | Any self-contained piece of work the model hands off |
| Model | The internal sub-agent model, or the model the work is for | The conversation's model |
| Tools | No executable tools | Read-only by default, bounded by the parent turn and the current delegation |
| Input | RiA prepares a separate request | A task brief and optional parent context or follow-up history |
| [Usage source](model-usage.md#call-attribution-and-admission) | `tool`, `summary`, `memory-extraction`, `memory-topics` or `scheduled` for automatic task reviews | `agent` |

## Internal sub-agents

Choose an **Internal sub-agent model** under **Settings → Models → Defaults & call settings**. Without a separate selection, RiA normally uses the model associated with the task. Internal jobs receive fixed instructions. A [summary request](../src/lib/chat/task-summary.ts) can preserve tool definitions to reuse a cached conversation prefix, with tool calls disabled.

If a different internal model fails and the caller allows fallback, [`runInternalAgent`](../src/lib/agents/internal.ts) can try the task's model once within the remaining deadline and call allowance. An explicit [key or model refusal](model-usage.md#after-changing-an-api-key) stops that handoff. Before submission, [access checks](../src/lib/models/access.ts) also reject a change to the internal model selection or either credential. This prevents a queued retry from sending the same material through a newly configured connection.

## Task sub-agents

The model calls `runSubagent` with a short `title` and a complete `task` brief.
The brief supplies the facts and decisions known only from the conversation,
then specifies the goal, scope, corrections, permitted actions and expected
result. For investigations, include the evidence needed to verify the findings.
For a ready-to-use deliverable, preserve the requested format and exclusions
when checking and relaying it. Delegation suits work such as reviewing many documents,
examining a large folder or comparing several approaches.
Independent tasks can run concurrently. [Model call limits](model-usage.md) and [tool scheduling](tool-trigger-unified-pipeline.md#concurrent-calls) can make some operations wait.

The brief describes the goal. The runtime enforces the delegation's permissions.
The main assistant keeps the checklist, checks the report and tells the user what
the sub-agent found. A user can also open the run record to read the report.

### Choosing context

The optional `context` field applies to new foreground and background tasks.

| Mode | What the child receives | Typical use |
| --- | --- | --- |
| `fresh` (default) | The brief and applicable workspace instructions | Independent research |
| `summary` | A focused handoff plus the latest request and corrections | Continuing a discussion or revising a document |
| `fork` | Eligible history from the exact parent step that delegated the task | Checking detailed decisions or comparing approaches in parallel |

Children started together use the same starting point. Each child receives a
separate view based on its tools and directory. Later messages and sibling
reports do not flow into the running child. [Steering the parent](conversation-management.md#changing-a-task-while-it-runs) requests cancellation of children working on the old plan. The parent can reassign work with a new brief. Review any actions that had already started.

The snapshot contains visible user text, eligible conversation text and paired
file or document reads that the child can access. For a delegated directory,
[context filtering](../src/lib/agents/parent-context.ts) makes paths relative
to that root and excludes reads outside it, the parent's assistant text and
the prior summary. User instructions and revisions can still carry over.
RiA excludes raw attachments, reasoning, approvals and application notices
and filters recognizable credentials. Keep secrets out of briefs and messages.
Earlier work stays compressed. A summary with mixed or unknown sources is
excluded, with eligible user excerpts kept when available. A replayed request
retains all applied revisions. When an interval between the summary and recent
messages contains clipped user instructions, inheritance stops and requests a
complete brief. A handoff may use
the internal summary model after filtering. It shares the turn's summary call
allowance. A child never writes its handoff into the parent's history.

When a window shrinks, the child can move from a snapshot to a summary and
then to the brief alone. If the remaining input cannot preserve required
constraints, the child stops and asks the parent for a complete brief.
The card and `checkSubagents` expose the requested context, the selected
mode and any fallback reason. A task stopped during preparation can have a
requested mode with no applied mode. A blocked handoff also records its reason.
The run stores these fields without an extra copy of parent history.
Context gives no extra permissions. Workspace and document access are checked
again before model requests and tool execution.

### Choosing permissions

| Field | Behavior |
| --- | --- |
| `access` | Defaults to `"read-only"` for every invocation, including follow-ups. Workspace edits, knowledge writes, terminal control and extensions require explicit `"inherit"`. |
| `tools` | An optional list of exact tool IDs without namespace prefixes. Only eligible tools on the list can run. If a nonempty list leaves no usable tools, the delegation fails before the child calls the model. An empty list allows reasoning from the supplied context alone. |
| `directory` | A workspace-relative subdirectory. Valid only for read-only work. Paths, search results and workspace instructions use that directory as the root. Only directory listing, file search and file reads are eligible. |

For example, this call limits a review to two tools in one folder.

```json
{
  "title": "Review onboarding",
  "task": "Check the setup guide for inconsistent prerequisites and cite the relevant passages.",
  "directory": "docs/onboarding",
  "tools": ["searchProjectFiles", "readProjectFile"]
}
```

Read-only limits which actions the assistant can take. Without a directory
restriction, eligible research tools can still query web or knowledge services.
Model calls, usage records and application caches still operate. Inherited commands
share the user's normal operating system permissions and working files. RiA does
not create a separate process sandbox or working copy for this task.

To follow up, set `previousId` to the latest completed run's `id` and omit
`context`, including `fresh`.
Repeat any directory restriction.
The workspace, directory identity, document scope and unattended mode must match.
[Follow-up history](../src/lib/agents/subagent-history.ts) requires a visible
`done` record with a report. Recent briefs, reports and action names can carry
over, including an indication that a result was unverified. The runtime checks the new
request against the current parent turn and applies the current approval rules.

### Execution and reporting

- **Scope.** [`prepareDelegation`](../src/lib/agents/task-runtime.ts) binds the
  workspace and applies the [delegated tool filter](../src/lib/agent/delegation.ts)
  before the child starts. It tracks the versions of documents used in the handoff
  and subsequent reads. A revoked grant or conflicting document version stops the
  child. If access fails at the final check, RiA withholds the report text and
  the arguments of held actions.
- **Model.** [`runTaskAgent`](../src/lib/agents/task.ts) checks the conversation's
  selected model before starting its own [step loop](agent-architecture.md#what-the-loops-share).
  A permitted [model switch](model-usage.md#optional-fallback) refits the child's
  context. A recorded access refusal blocks another submission. The child reports
  a sanitized provider error to the parent.
- **Independent compaction.** Each sub-agent's context is compacted like
  the main conversation's when it grows, through the internal sub-agent, and those
  summaries draw on the turn's allowance of summary calls, shared with the main
  answer and any other sub-agents of the turn.
- **Tools.** The parent turn's available tools and extension revisions set the
  upper bound. On-demand discovery sees the same filtered catalog. Questions,
  scheduling, the checklist, memory, conversation history, external files,
  image generation and managing sub-agents stay with the main assistant.
- **Approval.** What runs follows the conversation's approval rule (see
  [terminal tools](terminal-tools.md#approval-rules)). An action the rule would ask
  the user about is **not run**: the sub-agent is told so and carries on, and its
  report lists it, so the main conversation can do it where the user approves as
  usual. Under Auto, the review sees the user's own messages from the conversation,
  never the brief: the brief is the model's text and cannot authorize anything. The
  same holds for every tool that checks what the user asked for.
- **Stopping.** New turns have no default step cap. A child shares the launching
  execution's recorded limits and checks them again after waiting for a model
  slot. Stopping a turn stops its own foreground and background children,
  including those starting up. Children of earlier turns can still be stopped
  from their cards. Commands in unattended tasks inherit the task's time limit.
- **Result.** Foreground results include `id`, `title`, `status`, `report`,
  `notRun`, `toolCalls` and, when available, `contextInfo` with `requested`,
  `actual` once a mode is applied, and an optional `reason`. The status is `failed`
  with `error` when the provider fails, which the main answer can report, and `stopped`
  when the user stopped it from its card (the turn then carries on without the report).
  A `done` report can still have an `error`. Check [held actions](../src/lib/agents/report-status.ts)
  and [other evidence gaps](agent-architecture.md#interpreting-a-result) before relying on it.
- **Records and cost.** Its tool calls are steps of the turn's run, recorded under
  the call that started it (`agent_steps.parentToolCallId`); the execution record
  shows them inside the sub-agent's entry, with its report and the actions it did not
  run. Its model calls appear in usage under **Sub-agents** and are added to the
  turn's cost.

## Foreground and background

A foreground `runSubagent` call waits for the report. With `background: true` the call returns the task ID immediately, so the parent can continue work that does not depend on the report. The user can follow progress in either case. The assistant chooses whether and how to delegate from the request and the available tools.

While a sub-agent runs, both the list and detail views of `checkSubagents`
include the number of tool calls in completed steps. This count can advance
even when consecutive steps use the same tool. It includes unsuccessful
calls, so check the report for the actual outcome.

The [registry](../src/lib/agents/subagents.ts) stores each child's status,
report and actions it could not run in `subagent_runs`. A foreground child
returns its result directly and sets `delivered` when it finishes. A failed
result write returns `persistence-error` to the caller.

For background work, `delivered: true` closes automatic delivery. The flag
alone cannot establish that a model saw the report. Cancelling a [task run](../src/lib/chat/unattended.ts)
closes its pending reports. When a [history rewrite](../src/lib/chat/store.ts)
removes a launch receipt, RiA closes delivery for that child too.
The records remain available for inspection.

- **During the turn.** When `runSubagent` is available, the [chat loop](../src/lib/chat/stream.ts)
  checks for eligible background reports before each step. It can send a
  preview as an application notice with a reference to the full report. A [complete lookup](../src/lib/chat/answer-harness.ts)
  through `checkSubagents` also counts when it includes the finished report
  and `notRun`. Lists, searches and partial reads alone do not count.
  RiA marks these reports delivered in the transaction that saves a successful
  answer. Failure, a stop or a pause for approval leaves them pending unless
  delivery closes separately. A resumed turn can receive them again.

  A child can deliver a report while leaving actions unexecuted. Those actions
  keep [task completion](agent-architecture.md#interpreting-a-result) blocked
  across approval steps in the same reply and follow-ups within the same
  scheduled task. A later manual question can use an older report when the only
  issue was a held action. Reading it grants no permission to run that action.
  An empty report cannot establish a verified result.
- **After the turn.** A pending report from a completed or failed child can
  [wake an idle conversation](../src/lib/agents/subagent-continuation.ts)
  once its parent has saved a successful reply. Older reports with no link to
  a parent can still wake it. Pending reports from stopped or interrupted
  children or from failed or cancelled parent runs wait for a normal follow-up.
  RiA excludes them from automatic notices and their later steps.

  [Saving the notice](../src/lib/chat/persistence.ts) marks its reports delivered
  in the same transaction. If another reader claimed some reports first, RiA
  selects the remaining ones again. A failed notice save leaves the reports
  pending. Once the notice commits, a failure in the subsequent answer cannot
  trigger a second notice for those reports. A pending approval pauses notices
  until the user answers or declines it.

  A notice uses the usual completion alert and keeps unattended tool rules
  in a task conversation. [Spending limits](model-usage.md#turn-usage)
  follow the launch that produced the report. If a report requiring automatic
  limits arrives during a notice using foreground limits, RiA leaves the new
  batch for a separate notice. During automatic delivery, report lookups
  can read the reports admitted to that notice, its own children and
  previously delivered history.
- **On demand.** `checkSubagents` lists status, elapsed time and current activity. With an `id` it reads the corresponding task in this conversation. Reading a report does not start another child.

### Reading a long report

For a specific detail, call `checkSubagents` with the task ID and a short literal `search` term. Searches cover the report body and exclude unexecuted actions. One passage may contain several hits. `literalHits` counts occurrences on this page, including overlaps. When several occurrences share an excerpt, `hitsPerPassage` gives the number of new hits in each passage, in source order. A repeated page or overlapping context does not contribute additional occurrences. Check the surrounding text before counting records or drawing conclusions.

Start without offsets. To continue, pass the returned `nextSearchOffset` as `searchOffset` with the same ID and search term. RiA checks that the position came from a visible result or a saved continuation for that report and the same term. A previously issued position can be replayed while it remains available. If RiA rejects the position, use the continuation in the error when available. Otherwise restart without an offset. Earlier pages in the same turn still count toward recovery when the next read follows the last visible match.

A search covers the whole body only after consecutive pages from the start through `more: false`. A saved position alone cannot prove a total. A finished report stays fixed, so reuse passages that already answer the question. When the complete search is still visible, an abbreviated background notice can include the total for that term and show the passages on either side of page breaks together. Consecutive matches may have intervening text in the source. Try other wording or read the surrounding text if evidence is missing.

After compaction, RiA can restore recent unfinished search positions when the report is still available to the current task and there is room for the reader. If an invalid offset is rejected with a corrected position, follow it for that same report and search term through the final page. This resolves the failed continuation. Earlier passages still need separate evidence. Omit both offsets whenever you change the report or the search term.

For the complete record, use the task ID without a search. Follow `nextOffset` with `offset` and join fragments in order to reconstruct the JSON containing `report` and `notRun`. These offsets are independent of search positions. Unexecuted actions still require approval.

### Checking a calculation

When the request allows a full scan, the main assistant can use `analyzeReport` on a completed report in the current conversation. A report that finished with actions held for approval can still be read and analyzed. Other errors prevent analysis. Only the stored report body contributes to the calculation. The result shows how many actions did not run.

Reading an earlier report can succeed even if the original task needed approval. The actions remain unexecuted. Reading the report cannot authorize them, resolve a refusal or complete pending work in the current turn. If the user limits the task to existing reports, the assistant is instructed to stay within those sources and avoid new searches or delegation.

- Each of `after` and `before` must identify a single line. Both marker lines are excluded by default. When the request includes an endpoint, set `includeBounds` to `"after"` for the starting line, `"before"` for the ending line or `"both"` for both lines. The named markers must be present. The same filters apply to those lines as to the rest of the range. The sequence consists of nonblank lines in that range, optionally limited to lines containing `records`. Choose a marker shared by all records in the sequence, including records that fail the requested conditions.
- `where` requires every term on the record being selected. `exclude` rejects a line containing any listed term. `previous` and `next` check the adjacent records **before** applying those filters. All of these terms are case-insensitive literal substrings.
- Each qualifying line supplies one value by default. With `extract`, each nonempty, nonoverlapping whole match of a case-sensitive Rust regular expression supplies a value. Capture groups leave the full match intact. For example, `code=(A[0-9]+)` extracts `code=A52` including the label. `equals` compares the extracted value. A substring can still be part of a longer word. When counting finds matches joined to adjacent letters, numbers, marks or connector punctuation, the result breaks them out separately. Check the actual delimiters when the request calls for whole tokens.
- For exact occurrences in a plain list, use `count` with `splitOn` and `equals`. Each character in `splitOn` is a literal separator. Include both field and item boundaries. RiA splits the entire qualifying line, trims surrounding whitespace, skips blanks and counts every case-sensitive match. Spaces inside a value are preserved unless space is a separator. If the target touches a longer first or last item, the result can flag source lines for checking attached labels or trailing fields. Only the supplied separators affect the count. This mode cannot be combined with `extract` and does not interpret quoting or escapes.
- `count` returns the number of values. `distinct` counts different values and `select` retrieves a single value. Use `nth` for an ordered selection, starting at 1 from the front or −1 from the end. An ambiguous selection or incomplete scan cannot establish an answer.
- Use `sum` for one complete signed decimal field per qualifying line. For example, `balance=[+-]?[0-9]+(?:[.][0-9]+)?` can extract a labeled field from a pipe-delimited table. Filter rows first. `sum` does not accept `equals` or `nth`. Addition is exact. For a trailing unit such as `kg`, match the number, a space and the unit together. RiA requires the same unit throughout and reports it in the scope. An empty selection, missing or repeated fields, ambiguous boundaries, grouped digits and scientific notation cannot establish a total. Check the original lines if the result is inconclusive.

The calculation note identifies what was counted. A row counts once, while several matches or repeated list items can count separately on the same row. For zero matches it can distinguish an empty set of qualifying rows, a pattern with no matches and values rejected by the exact comparison. For a selection it shows the position among the filtered rows or matches in source order.

The note can flag rows omitted by a record marker, rejected rows that contained a requested list item and qualifying rows that yielded no value. For exact fields, copy the delimiters from the report. For example, `| active |` avoids matching `inactive` in a pipe-delimited status column. When two neighbor conditions never hold together, the note shows how often each held separately. If no candidate matches one side, check whether `records` omitted a row matching that neighbor. The note can point to such a line. Putting a guessed identifier directly in `extract` can test the guess without establishing its position among all candidates.

Distinct counts can identify two source lines sharing a value. Two examples may show the same key even when the total covers many unique keys. Check that labels outside a capture group belong in the key. Sums flag excluded boundary lines that also matched the row filters. When an endpoint is included in the range but a filter removes it, the note identifies the line and the filter. The result lists the contributing lines, showing just the first and last for more than eight rows. These checks leave the supplied filters unchanged.

For example, `batch= X X-1 X` has two entries equal to `X` when hyphens belong to the code. A word boundary alone would find three matches. Use `splitOn: "= "` with `equals: "X"` to count the two entries. Excluding the row because it contains `X-1` would also discard both valid entries. To count unique codes across groups, apply the row conditions once and use `distinct` with just the code as the extracted value.

The calculation can flag multiple values from a single row, repeated keys across rows and adjacent items that share a separator consumed by a regular expression. For example, matching `/X/` in `/X/X/` consumes the middle slash on the first match. For exact list items, use `splitOn` and `equals`. The tool leaves the requested calculation unchanged.

For a single exact answer, the assistant can submit a candidate with `verify`. Omit it when computing one component of a longer reply. RiA returns the computed value and whether the candidate matched. A conflicting final answer is marked unverified when that check was the only tool call immediately before the reply and no new instructions or reports arrived. If separate visible checks have matched different queries, the last matching value alone cannot constrain the entire reply. A rejected proposal still requires correction. Stops, failures and approval blocks take precedence. Exact answers must match both the generated reply and the stored reply, which trims outer whitespace. The check does not rewrite the answer. It checks only the supplied conditions, so the assistant still needs to compare them with the request.

RiA can shorten a repeated result in the model context while the complete original is still available. The report, query, position and contents must agree. The order and repetition of literal separators have no effect. A reference keeps approval information and the relevant continuation or calculation details.

When a lookup returns matching passages or the full body of the same report during a turn, RiA can show the latest visible calculation alongside its conditions. An empty search or a partial JSON record cannot bring back an earlier answer. The reminder distinguishes a proposal from the computed answer and leaves out the proposed text. A revised calculation supersedes it even if the new attempt fails. Parallel scans of the same source have no single latest value. When two visible scans of a report use different filters, RiA can point out which fields changed even if both answers agree. The assistant still has to check the order, overlap and completeness of a combined reply.

When a single calculation repeats an earlier visible result for the same query, RiA prompts the assistant to check all parts of the request and investigate any gaps. The reminder recognizes case changes in case-insensitive filters. Exact values and regular expressions remain case-sensitive. New instructions or incoming reports reset the comparison. The reminder leaves tool access and pending approvals unchanged.

A later lookup can recall a calculation even when another report has a background notice. A new search of the same report can show its own unfiltered total separately. The notice omits older totals for that report and leaves them out of the final text-only step. In a small context window, RiA reserves space for available report tools before adding these optional details.

### Stopping and reconnecting

A sub-agent still marked running when the service starts again was cut off by the restart:
it reads as **interrupted** and is not run again. A task's run counts as done only once its
background sub-agents have ended and the turns their reports woke have answered; stopping
the task stops them.

In the conversation each sub-agent is a card in the answer that started it: the title, a
**Background** tag, how long it has run and which tool it is using, a stop of its own, and
its report folded under it once it ends. The card follows the service's `subagent` events
on `/api/conversations/events`; `GET /api/conversations/[id]/subagents` lists them and
`POST /api/conversations/[id]/subagents/[subagentId]/stop` stops one.

## Testing

| Layer | Coverage |
| --- | --- |
| [Delegated directories](../tests/server/delegated-directory.test.ts) | Containment, workspace instructions, scoped search cursors and grant changes |
| [Task execution](../tests/server/subagents.test.ts) | Context selection and fallback, authority, follow-ups, approval, interruption, concurrent tasks and report delivery |
| [Model access](../tests/server/subagent-model-access.test.ts) | Refused credentials, changes during handoff, sanitized errors and submission counts |
| [Background delivery](../tests/server/subagent-wake.test.ts) | Parent outcome, conversation isolation, task ownership and spending limits |
| [Reports](../tests/server/subagent-reports.test.ts) | Context metadata, task ownership, stop races, bounded previews, literal searches and pagination |
| [Report calculations](../tests/server/report-analysis.test.ts) | Record boundaries, filters, exact matches, distinct counts, ordering, source excerpts and incomplete scans |
| [Shared interface](../tests/e2e/subagents.spec.ts) | Foreground and background cards, execution history and automatic continuation notices |
| [Electron window](../tests/e2e/desktop-subagent-context.spec.ts) | Context badges, handoff content, cancellation and reconnecting |

The optional [real-model scenarios](testing.md#real-model-scenarios) compare context choices across reviews, revisions, lookups and deliverables. Inspect both the child report and the answer delivered to the user. A correct mode label alone cannot establish answer quality.
