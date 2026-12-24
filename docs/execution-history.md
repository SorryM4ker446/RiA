# Execution history and recovery

New chat executions have no aggregate time, tool-step count or failure-count
ceiling. Terminal commands have no time limit in a conversation unless the model
names one; in a scheduled task an unnamed limit is one hour (see
[Terminal tools](terminal-tools.md)).

Whether to retry a failed tool call is the model's decision, guided by the
system prompt (adapt rather than repeat a rejected or failed operation); the
user can stop a turn at any time. Tool calls the model makes are not held to the
manual tool quota.
Manual cancellation, directory permissions, approval rules and configured model
call controls still apply. Historical executions retain their original budgets
and stop reasons. The execution details display unlimited counts and no total
deadline explicitly.

Long tool turns can produce reasoning longer than the user text-input limit
and more than 100 assistant message parts. Follow-up requests and approval
continuations accept that protocol state without truncating saved reasoning.
User text, non-assistant part counts, attachment limits, tool input validation
and approval binding checks still apply.

Historical tool evidence uses at most 4,000 characters per call. Terminal
outcomes and exit codes precede command excerpts; diagnostic lines, stderr,
reported file changes and captured stdout have separate budgets. Long streams
and inputs retain explicitly marked head/tail excerpts. The capture truncation
flag remains separate from historical excerpting, and partial file observations
retain their completeness and omitted-file counts. Excerpts cannot recover
output that was already lost at the terminal capture limit.

The smaller older-history excerpts and newly generated conversation summaries
reuse this formatter, prioritizing recent calls over long command prefixes.
Saved messages, existing summaries and active approval payloads are preserved;
historical records never authorize another execution.

Model-aware budgets and task handoffs now control long tool loops. See
[context capacity and task compaction](context-management.md) for configuration,
failure behavior, compatibility and remaining long-task limits.

## Chat tool details

Chat execution records use one tool-call list for live messages, saved full
details and step summaries, with the latest call first. Summaries are marked as
waiting while the request is active, or unavailable after it ends. They do not
pretend to contain a full command or terminal output.

New steps retain the SDK tool call ID. Full details enrich the matching call
without replacing its row, collapsing it or resetting the reader's position.
The existing run refresh detects newly linked messages and completion; details
are fetched at those transitions when missing or incomplete; complete live
messages are reused. Requests are aborted when the panel closes or the
conversation changes. Normal completion is recorded after response
persistence so the last refresh can retrieve its saved details. A save failure
ends the run as failed rather than leaving it running.

Historical steps remain supported. Full messages are linked by explicit run
identity, or by an unambiguous legacy request window. Call names and array
positions are never used to guess a match. Missing full messages retain their
saved summaries; an explicitly linked full historical message can be displayed
without inventing individual step associations.

After a service restart, RiA pauses unfinished chat runs and retains results
already recorded. A step recorded as waiting for approval was interrupted
before execution. A step that had started without a recorded result has an
unknown outcome and may already have changed state. Older interruption records
without that distinction are treated as unknown. Approval requests already
saved in a conversation remain available through the usual approval flow.

The first follow-up in the same conversation can use the interrupted run's
saved evidence even when no assistant reply was saved. RiA checks the whole
run for unresolved operations, including background work that outlived the
answer. Each request shows up to eight records within the available context
budget, with uncertain outcomes first. When tools are available, the model
can use `readConversationHistory` with the supplied `restartRunId` and
`offset` to read another page from that run. Each page replaces the previous
one for the current turn. Saved tool results keep only a page receipt.

To return to that task after other messages, open **Execution records**,
expand the original entry, and select **Continue this execution**. It sends
a new chat message linked to that run ID.
RiA checks that the record belongs to the conversation and that its workspace
evidence is still authorized. Paging repeats the authorization check. A
changed or revoked grant cannot be used to retrieve old workspace results.
When file reads are allowed, RiA compares available workspace file versions
with recorded changes. A prior single-file approval grants no new access.
RiA reuses results already available in the selected run's reply. The model
receives the recovered evidence for the request without adding it to
persistent summaries.

Background terminal commands keep their own launch and final-result records
under the run that started them. The final result stores the terminal status,
exit code, bounded output and any full-log reference. It may be saved after the
chat run has finished. After a restart, a launch without a final result is
presented as an unknown outcome. A missing exit receipt cannot establish
whether a process changed a file or completed an external operation.
RiA asks the model to verify the current state and external receipts before
proceeding. A possible repeat of an unresolved operation that supports
approval, such as running the same command again, requires a fresh decision
even when the conversation normally allows that action automatically.
Matching uses shortened records and cannot identify every equivalent operation.

If a request fails during preparation, notices about completed background
commands and user undo or redo actions remain available for the next turn.

## Task runs

Every run of a [task](tasks.md) is recorded: when it started and finished, whether it was scheduled or started by hand, its status (`running`, `succeeded`, `failed`, `interrupted` or `waiting_approval`), a fixed failure category, and the conversation or backup it produced. **Tasks → Run history** shows the latest 50. A run keeps its task's current name, and keeps its record after the task is deleted. A deleted conversation clears the run's link to it; backup cleanup may remove an older archive, so its entry opens the backup list.

Tasks run automatically only inside the desktop service. A browser development server says so on the task page. While a restore holds the workspace, polling defers without claiming a run. A restore switches every task off.

A claim and its run record are committed together, and the claim changes the very field it matched on, so one task cannot be running twice. Different tasks can run at the same time. Completion closes the run and moves the task's next run strictly past the completion time. At desktop service startup, runs still marked running become interrupted and are not replayed.

If the service cannot save a completion, it tries to close the original run with an unknown outcome. While writes remain unavailable, task queries can return HTTP 503 with the affected task and run IDs. Once storage recovers, RiA reconciles the same record without repeating the action. If the service restarted in the meantime, the remaining open claim is marked interrupted. Verify any external effects before starting another run.

## Recovery

There is no automatic retry. To try again, use **Run now** on the task, which starts a new run with its own identity; each model run can be charged again. After an interruption or failure, check the task's conversation and any backups first: a run can stop after a side effect but before its completion was recorded, and exactly-once filesystem durability across termination is not guaranteed. A tool call that was waiting for approval stays in the conversation for you to answer; no earlier approval is replayed.

## Retention, backup and diagnostics

Task run history retains at most 1,000 completed records for up to
90 days. Cleanup runs at startup and execution completion. Running records are
excluded. These limits are fixed in this version. Existing agent history remains
attached to its conversation and is deleted when that conversation is deleted;
this change does not add an agent retention policy.

Run history is local operational evidence, excluded from portable backups.
Existing history stays on the restoring machine, links to replaced conversations
are cleared and tasks are switched off. Old version-1 archives remain supported.
The background terminal records are attached to their execution and follow
its retention and deletion. The migration adds a table and index. Existing
records can supply only the launch or results they previously recorded.
Close the service and keep a full data-directory copy before rolling back to an
older application version.

`GET /api/diagnostics` downloads the latest 100 task runs
and 100 agent runs, with at most 32 step status/error entries per agent run.
Identities are hashed for correlation and string categories are allowlisted.
Goals, prompts, model names, messages, tool inputs/outputs, raw errors, paths,
provider keys, access credentials and desktop log contents are excluded.
Timestamps and statuses are still activity information.

## Local API

All endpoints require the normal local credential, Host and Origin checks and return private/no-store responses.

| Endpoint | Behavior |
| --- | --- |
| `POST /api/chat/:id/stream` | Send a text update with the live stream's server-issued `target`, a unique request `id` and `text`. The same ID and text are idempotent on the active target. An expired or mismatched target returns 409. |
| `GET /api/tasks/runs` | Latest 50 runs, optionally for one task with `?taskId=`, and the retention constants |
| `POST /api/tasks/:id/run` | Starts a run now; 202 once started, 409 while one is in progress |
| `POST /api/tasks/:id/stop` | Stops the run in progress; 409 when there is none |
| `GET /api/diagnostics` | Download bounded sanitized JSON diagnostics |

Activity reviews are now read by the model through `readWorkspaceActivity` inside an ordinary prompt task, so their outcome is the run's own. See [factual workspace reviews](workspace-reviews.md).
