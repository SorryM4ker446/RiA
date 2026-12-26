# Sub-agents

RiA hands work to sub-agents of two kinds. They share one runner underneath
(`src/lib/agents/`): the model a call runs on, one deadline across its attempts,
the caller's stop, and cost recording. Their contracts are opposite.

| | Internal sub-agents | Task sub-agents |
| --- | --- | --- |
| Started by | RiA itself, around a turn | The model, with the `runSubagent` tool, when it judges the work suits one; the composer does not offer it |
| Work | Approval review under Auto, context and task summaries, long-term memory, planning a web search | Any self-contained piece of work the model hands off |
| Model | The internal sub-agent model, or the model the work is for | The conversation's model |
| Tools | None | Read-only by default, bounded by the parent turn and the current delegation |
| Input | RiA prepares a separate request | A task brief and optional parent context or follow-up history |
| Usage source | `tool` or `summary`, as before | `agent` |

## Internal sub-agents

**Models → Defaults and call settings → Internal sub-agent model** picks the chat
model for this work; unset, the model the work is for does it (stored as
`auxiliary` in the preferences, as before). Each call runs on the chosen model and,
if that fails, once on the model the work is for, within one deadline: a fallback
gets no fresh time. Summaries keep no deadline of their own (their calls are bounded
by size) and are not retried once a turn has no summary calls left. Their
instructions are fixed and they get no tools, so text in a page, file or tool result
cannot make them do anything.

## Task sub-agents

The model calls `runSubagent` with a short `title` and a complete `task` brief.
The brief supplies the facts and decisions known only from the conversation,
then specifies the goal, scope, corrections, permitted actions and expected
result. For investigations, include the evidence needed to verify the findings.
For a ready-to-use deliverable, preserve the requested format and exclusions
when checking and relaying it. Delegation suits work such as reviewing many documents,
examining a large folder or comparing several approaches.
Several calls in one step run at the same time, with no fixed limit.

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
reports do not flow into the running child. The parent checks the returned
report against the latest instructions and can stop or reassign work.

The snapshot contains visible user text, eligible conversation text and paired
file or document reads that the child can access. File paths use the delegated
root. RiA excludes raw attachments, reasoning, approvals and application notices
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

To follow up, set `previousId` to the last successful run's `id` and omit
`context`, including `fresh`.
Repeat any directory restriction.
The workspace, directory identity, document scope and unattended mode must match.
Recent briefs, reports and action names can carry over. The runtime checks the new
request against the current parent turn and applies the current approval rules.

### Execution and reporting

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
- **No step cap.** Stopping a turn stops its own foreground and background
  children, including those starting up. Children of earlier turns can still
  be stopped from their cards. Commands in unattended tasks inherit the
  task's time limit.
- **Result.** Foreground results include `id`, `title`, `status`, `report`,
  `notRun`, `toolCalls` and, when available, `contextInfo` with `requested`,
  `actual` once a mode is applied, and an optional `reason`. The status is `failed`
  with `error` when the provider fails, which the main answer can report, and `stopped`
  when the user stopped it from its card (the turn then carries on without the report).
- **Records and cost.** Its tool calls are steps of the turn's run, recorded under
  the call that started it (`agent_steps.parentToolCallId`); the execution record
  shows them inside the sub-agent's entry, with its report and the actions it did not
  run. Its model calls appear in usage under **Sub-agents** and are added to the
  turn's cost.

## Foreground and background

By default the step that calls `runSubagent` waits for the report. With `background: true`
the call answers at once with the sub-agent's `id` and the turn goes on, as Claude Code's
`run_in_background` does. The tool's description says which suits what: waiting when the
result is needed to go on, the background when there is other work meanwhile or the user
should not wait.

Whether to start one is the model's judgement, not a keyword match. The description gives
the test (work that can be written up as a brief, and is either heavy enough to crowd the
model's context or something the user wants done apart: split up, side by side, out of the
way) with worked examples of both kinds, in the manner of the checklist tool. A user who wants
work handed off is understood without saying "sub-agent"; a user asking what sub-agents are
is answered, not handed a sub-agent. The real-model eval scores both
(`subagent-by-intent`, `subagent-question-is-not-a-request`).

While a sub-agent runs, both the list and detail views of `checkSubagents`
include the number of tool calls in completed steps. This count can advance
even when consecutive steps use the same tool. It includes unsuccessful
calls, so check the report for the actual outcome.

Every sub-agent has a record in `subagent_runs` (status, report, actions not run, whether
the model has been given the report), kept by the registry in `src/lib/agents/subagents.ts`.
A background report reaches the model by itself, once. It counts as handed over only when
the conversation has saved what carries it, and it is marked in the same write; until
then it stays waiting:

- **During the turn.** Before each step, reports of background sub-agents that have
  ended are taken and sent as an automatic notice, marked as not coming from the user;
  the turn keeps it for its remaining steps. An explicit tool read also holds the report
  for that turn. The report is marked given in the same transaction that saves the
  successful answer. A turn that fails, is stopped, or ends asking for an approval
  leaves them waiting: the turn that resumes from the approval takes them again. A later
  turn reads a given report again with `checkSubagents`, by id; it is not written into
  the conversation's history.
- **After the turn.** A report that ends while the conversation is idle wakes it
  (`src/lib/agents/subagent-continuation.ts`): a turn starts whose message is that
  notice, saved with a `notice` marker so the conversation shows a line ("sub-agent X
  ended; RiA carries on") rather than a message from the user. The notice and the mark
  are one transaction; if another reader marked any of those reports first, the notice
  is not saved and the rest go in a fresh wake. A woken turn whose notice could not be
  saved (an approval came first, the write failed) is not retried at once: the reports
  go with the next request or the next change that lets the conversation go on. A
  report that comes while a turn runs is taken by its next step, or wakes the
  conversation when that turn ends. Nothing is woken while the conversation waits for an
  approval: answering it resumes a turn that takes the reports, and declining it wakes
  the conversation for them. Nothing is woken after a turn the user stopped, or for a
  sub-agent that was stopped or interrupted; those are told at the next chance. A woken
  turn ends with the usual completion alert. In a task conversation it keeps
  unattended tool restrictions. [Spending limits](model-usage.md#turn-usage)
  follow the launch that produced the report, including when a manual task
  finishes its work in a later turn.
- **On demand.** `checkSubagents` lists the conversation's sub-agents with their status,
  run time and current tool, and with an id gives one report. The model need not poll.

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

`tests/server/delegated-directory.test.ts` checks directory containment, scoped
instructions, search cursors and grant changes. `tests/server/subagents.test.ts`
covers the tools offered, read-only enforcement, follow-ups, actions held under Ask
and run under Full access, nesting and cost, parallel runs, stopping, provider
failures, the internal runner's fallback and deadline, the unattended time limit
only in scheduled turns, summaries counted against the turn's allowance, and in the
background: the id handed back at once with the report joining the next step, a late
report waking the conversation with a notice, stopping one from its card and all of
them with a turn, interrupted ones after a restart, a task waiting for them, a report
held through an approval and delivered once it is declined, a notice that cannot be
saved leaving its report for the next request, reports ending one after another each
waking once, and two readers racing to hand over the same report.
`tests/e2e/subagents.spec.ts` checks the card, the execution record and the background
flow through the offline model (`OFFLINE_SUBAGENT`, `OFFLINE_SUBAGENT_BG`), and that a
notice shows as a line.
