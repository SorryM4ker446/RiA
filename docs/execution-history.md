# Execution history and recovery

| To check | Where to look |
| --- | --- |
| What RiA did before and after each [steering update](conversation-management.md#changing-a-task-while-it-runs) | Expand the corresponding section in the answer. It follows the order of the work. |
| A command, file operation or interrupted step | Open **Execution records** above the composer and expand the entry. The latest tool call appears first. |
| Model calls and cost for the answer | Check [**Turn usage**](model-usage.md#turn-usage) in its execution details. For totals across conversations, open **Settings → Usage**. |
| A scheduled task, its result or its backup | Open **Tasks → Run history**. |

You can [stop a running answer](conversation-management.md#stopping-a-turn) at any time. New chat executions have no overall deadline or fixed limit on tool steps or failures. [Terminal commands](terminal-tools.md) can have their own timeout. Directory permissions, approvals and model call controls still apply. Historical executions retain their original budgets and stop reasons.

## Chat tool details

Open a tool call to inspect its available inputs and results. RiA can show a short step summary while the call is running and fill in the details as they arrive. If full details are unavailable, the saved summary remains. Older records may have fewer details.

For a file batch, review each path separately. For a command, check the status, exit code, diagnostics and any full-log link. Long output can be shortened twice, first when the terminal captures it and again when RiA selects excerpts for [model context](context-management.md). Excerpts cannot recover output that the terminal never captured.

A [sub-agent](subagents.md#choosing-context) can finish after the parent reply. Its card can show which context it received and why RiA used a smaller handoff. Check the latest report and the operations recorded under the launching execution before repeating work.

### Resuming after a restart

After a service restart, RiA pauses unfinished chat runs and retains results
already recorded. A step recorded as waiting for approval was interrupted
before execution. A step that had started without a recorded result has an
unknown outcome and may already have changed state. Older interruption records
without that distinction are treated as unknown. A saved reply waiting for
approval can still be resumed. A stopped or incomplete reply closes its
unfinished approval requests. Check the recorded outcome before asking again.

The first follow-up in the same conversation can use the interrupted run's
saved evidence even when no assistant reply was saved. RiA checks the whole
run for unresolved operations, including background work that outlived the
answer. If the previous reply spans several approvals, RiA also checks the
earlier execution records linked to that reply for unconfirmed actions. A
matching action needs approval again. **Continue this execution** keeps
the goal and readable pages of the selected execution. Other stages of the
same saved reply contribute only to the check for repeated actions.

Each request shows up to eight records within the available context
budget, with uncertain outcomes first. When tools are available, the model
can use `readConversationHistory` with the supplied `restartRunId` and
`offset` to read another page from that run. Each page replaces the previous
one for the current turn. Saved tool results keep only a page receipt.

To return to that task after other messages, open **Execution records**,
expand the original entry and select **Continue this execution** if offered.
This sends a new chat message linked to the interrupted execution. Review any
unresolved operations first, including work delegated to a sub-agent.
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

Each run records its start and finish times, trigger, [status](tasks.md#api), failure category and any conversation or backup it produced. **Tasks → Run history** shows the latest 50. A run shows its task's current name and stays in the history after task deletion. Removing the conversation clears its link and closes any outstanding approval. Backup entries open the backup list because cleanup may have removed an older archive.

Tasks run automatically only inside the desktop service. A browser development server says so on the task page. While a restore holds the workspace, polling defers without claiming a run. A restore switches every task off.

A claim and its run record are committed together, and the claim changes the very field it matched on, so one task cannot be running twice. Different tasks can run at the same time. Completion closes the run and moves the task's next run strictly past the completion time. At desktop service startup, runs still marked running become interrupted and are not replayed.

If the service cannot save a completion, it tries to close the original run with an unknown outcome. While writes remain unavailable, task queries can return HTTP 503 with the affected task and run IDs. Once storage recovers, RiA reconciles the same record without repeating the action. If the service restarted in the meantime, the remaining open claim is marked interrupted. Verify any external effects before starting another run.

## Recovery

An interrupted scheduled run is not automatically retried. Check its conversation, files and backups first. An action may have taken effect before RiA could record the outcome. Answer any outstanding approvals in the conversation. To try the task again, choose **Run now**. This starts a separate run and can incur new charges.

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
The export distinguishes step, failure, time and cost limits from an unavailable
budget check. Unknown error codes appear as `other`.
Goals, prompts, model names, messages, tool inputs/outputs, raw errors, paths,
provider keys, access credentials and desktop log contents are excluded.
Timestamps and statuses are still activity information.

## Local API

All endpoints require the normal local credential, Host and Origin checks and return private/no-store responses.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/chat/:id/stream` | Follow the active turn from its beginning. Returns 204 if none is running or the saved run was already seen via `x-ria-seen-run-id`. |
| `POST /api/chat/:id/stream` | Send a text update with the live stream's server-issued `target`, a unique request `id` and `text`. The same ID and text are idempotent on the active target. An expired or mismatched target returns 409. |
| `DELETE /api/chat/:id/stream?turnId=…` | Request a stop for that turn. A missing or mismatched identity returns `stopped: false`. |
| `GET /api/conversations/:id/turn-usage?ids=…` | Read usage for the answer's comma-separated execution IDs in this conversation. |
| `GET /api/tasks/runs` | Latest 50 runs, optionally for one task with `?taskId=`, and the retention constants |
| `POST /api/tasks/:id/run` | Starts a run now; 202 once started, 409 while one is in progress |
| `POST /api/tasks/:id/stop?runId=...` | Requests cancellation of the specified run. Returns 409 if it is no longer active or already finishing. |
| `GET /api/diagnostics` | Download bounded sanitized JSON diagnostics |

Activity reviews are now read by the model through `readWorkspaceActivity` inside an ordinary prompt task, so their outcome is the run's own. See [factual workspace reviews](workspace-reviews.md).
