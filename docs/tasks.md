# Tasks

A task is something RiA does by itself at a time you choose. There are three kinds:

| Kind | What happens when it runs |
| --- | --- |
| **Have the model do it** | The task's prompt is sent as a message in the task's own conversation, and the model answers with the tools that conversation allows. |
| **Back up the workspace** | A workspace backup is created. No model is involved. |
| **Remind me to back up** | A reminder is raised when there has been no backup for 7 days. No model is involved. |

Open **Tasks** in the sidebar and choose **New task**, or ask in a conversation ("every weekday at 9, summarise …"). The model uses `createTask`. Under **Ask**, **Accept edits** or **Auto**, you approve the proposed task before RiA saves it. **Full access** allows creation without an approval card. Tasks created through chat start switched on.

The tasks themselves are made and changed on the **Tasks** page. **Settings → Automation & notifications** holds only what applies to all of them: the [background task rules](#background-task-rules) and which outcomes [notify you](#being-told).

## Templates

**New task** starts from a template: **Custom task** (blank), **Daily brief**, **Weekly summary**, **Scheduled backup** or **Backup reminder**. The same templates are offered as shortcuts while the list is empty. A template only fills in the form — the name, the prompt in the interface language, and a suggested schedule — and nothing is created or run until you save it. Choosing another template replaces what the last one filled in; the time zone stays.

The daily brief and the weekly summary are ordinary prompt tasks. Their prompt asks the model to read the workspace's recorded activity with the `readWorkspaceActivity` tool and summarise it, and you can rewrite it like any other.

A task made from the brief or the summary remembers its template. The model answers in the language its prompt is written in, so as long as you have not rewritten them, the task's name and prompt are not stored at all: each time the task is shown it uses the template's wording in the interface language, and each time it runs it uses the wording in the language last chosen in the app (before one is chosen, the desktop passes the language its settings hold). Saving the form with the wording unchanged keeps the task on its template; a name or prompt you rewrote is yours and stays as you wrote it, and clearing your changes back to the template's wording hands it back. A later change to a template's wording reaches every task still using it. Only task names and prompts work this way; chat and assistant templates are not affected.

## One conversation per task

The first admitted prompt creates a conversation named after the task. Later runs use that conversation, so the model can see earlier work and you find the task's output in one place.

The row's name opens the conversation, and so does **Open conversation** in its ⋯ menu, a run in the run history, the task's notice in the reminder center and a click on its system notification. Each opens that conversation even when chat last had another one open. If you delete the conversation, the next run starts a new one. Deleting the task keeps its conversation and its run history. You can still answer a pending request there. Answering it closes the wait in the run history and marks the corresponding notice as read.

A run is a turn the service holds, like any other ([several conversations at once](conversation-management.md#several-conversations-at-once)). A conversation that is open while its task runs shows the answer as it is written, and **stop** there stops the run. A conversation answers one turn at a time: a run that falls due while you are getting an answer in its conversation waits for that answer to end and then goes ahead, reading the conversation as it is by then; other tasks that fall due meanwhile are not held up by it (if that answer ended asking for an approval, the run records **Needs approval** instead). A message sent from a page that had not caught up is still answered with the task's latest turn in view, because the service fills in turns the page did not have.

The conversation starts with nothing from the conversation the task was created in, so a prompt must say everything the run needs.

A task's conversation uses the **General assistant**. You cannot apply an assistant template to it. During an automatic run the model cannot ask an interactive question or use the tools for finding, reading, editing or organising files outside the workspace. Choose a working folder for tasks that need project files. Turning on memory or choosing **Full access** leaves those restrictions in place.

## What a task decides

Besides its prompt and schedule, a task decides how every turn in its conversation runs, a run and a message you type there alike. These are under **Advanced** in the task form. A built-in action has no conversation and takes none of them.

- **Model** uses the task's own model or, with **Follow the default chat model**, the default at the time of each turn. Choosing a model in the conversation changes the task. **Default** returns it to the workspace default. You can edit other fields while a saved model is unavailable. A removed model or [access refusal](model-usage.md#after-changing-an-api-key) blocks the run until you resolve the problem or change the selection.
- **Working folder**: none by default, so a task starts as a conversation without a workspace. A folder chosen for the task is the one its turns work in, from the first run on, and it stays with the task if the conversation is deleted. The folder picker in the conversation changes the task's folder. Withdrawing the folder's permission clears it.
- **Approval rule** defaults to **Ask**. An edit or command that needs approval waits in the task's conversation. **Accept edits** permits edits to workspace files. **Auto** also allows reviewed commands and extension calls that pass review. **Full access** permits these actions without review. See [approval rules](terminal-tools.md#approval-rules) and [Approvals](#approvals).
- **Long-term memory**: off by default: a task repeats the same instruction by itself, and what it says is not something you said about yourself. Turned on, the task's conversation reads and adds to MEMORY.md like any other; turned back on after a while off, nothing said while it was off is read for notes. The memory switch in the conversation changes the task's.
- **Effort**: **Follow settings** (the default) uses the reasoning setting in Settings → Models; **No thinking**, **Low**, **High** or **Max** override it for the task's turns.
- **Notifications**: which of its outcomes become system notifications, see [Being told](#being-told).

The conversation's own controls for these show the task's values and save to the task. The service refuses a request to change them on the conversation itself. Once the task is deleted, its conversation becomes an ordinary one, with no folder until you choose one, and keeps the latest memory setting. A portable backup also saves the setting in effect when the backup was made.

## When a task runs

**When to run** offers:

- **Once**: a date and time.
- **Every hour**, at a chosen minute.
- **Every day**, **Weekdays**, **Every week** or **Every month**, at a chosen time.
- **Run by hand only**: no time at all. The task runs when you choose **Run now**; it is never due, so it has nothing to pause, catch up or miss.
- **Custom**: a five-field cron expression, `minute hour day-of-month month day-of-week`. For example, `0 9 * * 1-5` is 09:00 on weekdays and `*/15 * * * *` is every quarter of an hour. Lists (`1,15`), ranges (`1-5`) and steps (`*/2`) are accepted; `7` and `0` are both Sunday. When both day fields name days, either one is enough, as in cron.

Times are read in the task's IANA time zone, which starts as the device's own. A daily 09:00 stays at 09:00 local time across daylight saving changes. A time the clocks skip that day is skipped rather than moved to another hour. A time the clocks pass twice runs once, at the first. A monthly day that a month does not have (the 31st in April) skips that month.

For a one-time task, a timestamp with a UTC offset or `Z` specifies the exact instant. The calendar date must exist even when an offset is supplied. The editor shows the local time to the minute. Editing the title or instructions keeps the original instant, including seconds, fractions and a later occurrence of a repeated hour. Changing the date, time or time zone schedules the displayed time in the selected zone.

A schedule that never occurs (`0 0 31 2 *`) is refused when saved. So is a one-off time that has passed or does not exist in its time zone.

A task that runs once is switched off after it runs at its time. Running it by hand before then leaves that time still to come. A manual start at or after the due time covers that occurrence. If you change the schedule during a run, the new time survives completion and restart, even if the system clock moves back. To run a used-up task again, choose a new time before switching it back on.

## While RiA is running

Tasks run only while the desktop app is running, including when it is minimised to the tray. The service looks for due tasks at startup and once a minute. There is no Windows scheduled task and no cloud scheduler. Nothing runs while the computer is off or asleep.

A machine that was asleep or closed catches up **once**: a task that was due during the gap runs on the next check, and its next run is computed from the current time. A week away owes one run, not seven.

### Missed times

A run that starts more than 10 minutes after its time is **late**: RiA was not running, or the task was still busy with its previous run. What happens is chosen per task under **If its time is missed**:

- **Run once when possible** (the default) runs it, and tells the model, with the request's reference data, when the run was due, how late it is and how many later times passed. A brief written three hours late can then say so and cover the gap.
- **Skip it and wait for the next time** records the run as **Missed**, sends nothing, notifies you and waits for the next time. A one-off task whose time was missed this way is used up.

Each run in the history shows the time it was due when it ran late, and how many later times of the task passed without a run of their own, whether before it could start or while it was still running. A run started by hand is never late.

Each task runs at most once at a time. Different prompt tasks can start together. Their model calls share **Maximum concurrent calls** in **Settings → Models** (up to 32). Interactive calls go first when both are waiting. A task releases its place while a command or build runs. A temporary provider failure can be retried automatically unless a background spending limit is set.

The two built-in backup actions take turns and use no model slots. A restore leaves due tasks unclaimed. A successful restore switches every task off. Review the folder and approval settings before turning a task back on.

On restart RiA marks unfinished runs **Interrupted** and leaves their prompts, reminders and backups alone. A repeating task continues at its next scheduled time. A one-off occurrence already claimed by the scheduler is used up. A manual run before a future one-off time leaves that time in place.

If RiA could not record the result of a run, a later poll, opening run history or a manual start can repair the record. A failed run with `OUTCOME_UNKNOWN` means the action may already have happened. Check the conversation, files or backup list before starting it again. Recovery itself never reruns the action.

A browser-only session (`next dev` or the browser test harness) shows the tasks and can run one by hand, but runs nothing on its own.

## Approvals

If the model calls a tool that needs your approval, RiA saves the request in the task's conversation. The task shows **Needs approval** and you receive a notice. Examples include editing a file under **Ask** and creating another task under any rule except **Full access**.

Approve or reject it in the conversation, and the turn carries on as it would have with you present. Until you answer, later runs of that task do not send another message past the open request; each one records **Needs approval** and does nothing else.

Answering the request, declining it or sending a new message past it closes that wait and marks the matching notice read. An older response cannot close a newer request. A [resumed approval](../src/lib/chat/turn.ts) from an automatic run keeps its background spending limits and external file restrictions. Since the user is now present, the resumed turn can ask an interactive question.

## Background task rules

**Settings → Automation & notifications → Background task rules** covers prompt tasks that start on their own. **Run now** uses the normal interactive limits. Backups and backup reminders use no model calls.

- **Runs a day** accepts 0–1,000 and defaults to 1,000. Each automatic prompt takes one place, even if it needs several model calls. A task still waiting for approval sends no new prompt and uses no additional place. At the limit, RiA records **Skipped**, sends a notice and advances the schedule. A skipped one-off occurrence is used up.
- **Estimated limit per call** and **Estimated daily limit** are optional USD limits. RiA reserves the estimate before sending each attempt. With either limit set, missing prices or an estimate above the remaining allowance can block a call with `BACKGROUND_LIMIT`. RiA releases a reservation only when [settlement](model-usage.md#call-attribution-and-admission) confirms a local failure or stop before submission. Submitted calls and attempts still pending at restart keep their reservations. Concurrent calls cannot both spend the same remaining allowance.

The [scheduler](../src/lib/scheduler/jobs.ts) claims the occurrence before the [chat caller](../src/lib/chat/unattended.ts) acquires the conversation and checks for a pending approval. For automatic prompts, [`admitTaskPrompt`](../src/lib/scheduler/runner.ts) then checks the current model binding in the same transaction that reserves the daily place and links a new conversation if needed. If the task follows a missing default or the selected model already has an access refusal, this check leaves no empty conversation and uses no daily place. A refusal from the provider after admission still counts as a run.

Estimates include visual input and tool definitions when present. The same spending limits cover [sub-agent](subagents.md) calls, summaries needed during the turn and follow-ups on automatic reports. Each image attempt, including a fallback, needs its own rate and allowance when a money limit is set. Estimates can differ from provider charges.

Embedding calls use the configured input price. If a limit blocks an embedding, RiA can still save a knowledge entry locally and use keyword search. A blocked call can stop a task that depends on its result.

A day follows the budget time zone in **Settings → Models**. Restoring an older backup leaves the device's daily counters in place. Usage lists the main conversation calls under **Automatic task runs** for scheduled work and under chat for **Run now**. Sub-agent and media calls keep their own usage labels.

## Running, stopping and editing by hand

- **Run now** starts the task immediately, whether or not it is switched on, and does not switch it on.
- **Stop** targets the displayed run, including the background sub-agents it started. An accepted stop ends the run with `ABORTED`. A delayed stop cannot cancel a later run or a separate reply in the same conversation. A queued backup can be stopped until its write begins. Completed changes remain, and the provider may still charge for a submitted call.
- **Edit** changes the name, prompt, schedule, time zone, model, folder or what happens to a missed time. Changing when it runs recomputes the next run; pausing, resuming, and saving the form with the schedule as it was do not, so a run already due stays due.
- **Pause** and **Turn on** switch the task off and on.
- **Delete** removes the task. A running task must be stopped first.

The kind of a task cannot be changed after creation. While a save is pending the form locks its fields. If a competing change to the schedule causes a conflict, reopen the task and check the current schedule before saving again.

## Being told

When a prompt task finishes, fails, needs verification or approval, is skipped or misses its time, RiA raises a notice in **Settings → Automation & notifications → Reminder center**. Each task has one notice. Each new result updates its place in the list and its displayed time. Deleting the conversation closes pending approvals, marks their notice as read and redirects task notices for that conversation to **Tasks**.

When a task runs again, its previous notice ID can refer to a new result. The home page and reminder center send the quoted `updatedAt` timestamp from the displayed notice in `If-Match` when marking it read or dismissing it. If the version has changed, the service returns HTTP 412 and leaves the newer notice untouched. Older clients can still omit this header.

**Task notifications** in the same section controls which outcomes produce desktop notifications. All six are on by default. Each task also has a **Notifications** setting of **Every run** (the default), **Important only** (everything but a plain success) or **Off**. The desktop shows a notification only when both settings allow it. RiA marks the notice as handed to the desktop before requesting the notification, so a crash or a refused notification does not cause a retry. The notice stays in the reminder center either way.

Clicking a system notification brings the window forward on the task's conversation; the page moves there itself, so a draft elsewhere is kept. A system notification shows the task's name, which may appear on the lock screen. Windows notification settings, Focus Assist and Do Not Disturb can still hide it.

## Costs and limits

A prompt task makes the same model calls a message would, and each run can be charged. The model call limits in **Settings → Models** apply to these calls, and automatic runs are also held to the [background task rules](#background-task-rules).

A workspace holds up to 200 tasks. A prompt can be up to 20,000 characters and a name up to 120. Run history keeps at most 1,000 finished runs for up to 90 days; the page shows the latest 50.

## Upgrading from to-dos

Earlier versions had a to-do list with due reminders, and four fixed schedule kinds in the settings. The `20261110100000_unified_tasks` migration converts them:

- Unfinished to-dos become prompt tasks that are **switched off**. The title and details become the prompt. A deadline, if there was one, becomes a one-off time; it is usually in the past, so choose a new time before switching one on.
- Finished to-dos are not carried over.
- Scheduled backups and backup reminders keep their kind, time and on/off state.
- The daily brief and weekly summary become ordinary prompt tasks, **switched off**. A run now makes model calls with tools, which the old schedule never did, so whether they run again is your decision. They are linked to their templates (`20261112100000_task_templates`), so they are worded in the interface language like a brief made today.
- `20261115100000_task_settings` adds the task's memory switch, notification choice and effort, and lets a task have no next time. A task whose conversation already had memory on keeps it on; every other task starts with it off. The approval rule comes from `20261114100000_approval_rules` ([approval rules](terminal-tools.md#approval-rules)).

The desktop app backs up the database before applying the migration, and that backup still holds every to-do. Older application versions cannot read the converted tables; restoring the pre-upgrade database copy is the way back.

Workspace archives keep their `tasks` field, which is now always empty. Restoring an older archive does not bring its to-dos back.

## API

All endpoints require the normal local credential, Host and Origin checks, return `Cache-Control: no-store`, and share a rate limit of 30 changes per minute.

| Endpoint | Behaviour |
| --- | --- |
| `GET /api/tasks` | `{ data: Task[], automaticExecution }`. `automaticExecution` is true only in the desktop service. |
| `POST /api/tasks` | Creates a task; 201. See the fields below. |
| `PATCH /api/tasks/:id` | Changes `title`, `prompt`, `enabled`, `cron`, `runAt`, `timeZone`, `catchUp`, `model`, `workspaceGrantId`, `approvalRule`, `usesMemory`, `notify` or `reasoningEffort`. A `runAt` ends a repeat; a `cron` replaces a one-off time; `cron: null` with `runAt: null` makes the task run only by hand. A schedule sent back unchanged leaves the next run where it was. |
| `DELETE /api/tasks/:id` | Deletes the task; 409 while it runs, 404 when it is not there. |
| `POST /api/tasks/:id/run` | Returns 202 with `data.runId` once the run starts, or 409 if one is already running. |
| `POST /api/tasks/:id/stop?runId=...` | Returns 202 when cancellation is accepted, 400 for a missing or invalid ID, or 409 when that run is absent or already finishing. |
| `GET /api/tasks/runs` | The latest 50 runs, optionally `?taskId=`. A run keeps its task's current name, or `null` after the task is deleted. |
| `POST /api/tasks/notifications` | Desktop only (403 elsewhere). A **claim**, not a read: returns up to 10 notices not yet shown and marks them shown. |

Creation fields:

| Field | Meaning |
| --- | --- |
| `kind` | `prompt` (default), `scheduledBackup` or `backupReminder`. |
| `title` | 1–120 characters. |
| `prompt` | Required for `prompt`, refused for the built-in actions. |
| `cron` or `runAt` | At most one; with neither, the task runs only by hand. `runAt` is a local `YYYY-MM-DDTHH:mm` read in `timeZone`, or an ISO instant with an offset. |
| `timeZone` | An IANA name; numeric offsets are refused. |
| `enabled` | Defaults to `false`, so a client that forgets it creates a task that does nothing. |
| `model` | `{ providerId, modelId }` of a model added for chat, or `null` (default) to follow the default chat model. Prompt tasks only. |
| `workspaceGrantId` | A granted folder, or `null` (default) for none. Prompt tasks only. |
| `approvalRule` | `ask` (default), `acceptEdits`, `auto` or `full`. Prompt tasks only. |
| `usesMemory` | `false` (default) or `true`. Prompt tasks only. |
| `notify` | `all` (default), `important` or `off`. Prompt tasks only. |
| `reasoningEffort` | `null` (default, follow Settings → Models), `off`, `low`, `high` or `max`. Prompt tasks only. |

A task reads back with `id`, `kind`, `title`, `prompt`, `enabled`, `cron`, `timeZone`, `catchUp`, `model`, `workspaceGrantId`, `approvalRule`, `usesMemory`, `notify`, `reasoningEffort`, `chatId`, `nextRunAt` (`null` for a task run only by hand), `lastRunAt`, `lastStatus` and `lastError`. Use the active task's `runningRunId` to stop that particular run.

A disabled one-time task can return `timeConsumed: true`. Its displayed `nextRunAt` has already been claimed, even if a clock correction puts that date in the future. Choose a new time before enabling it again. The service maintains this flag and rejects an attempt to reuse the claimed time.

`lastStatus` starts as `null`. Possible values are `running`, `done`, `unverified`, `failed`, `interrupted`, `waiting_approval`, `approval_closed`, `skipped` and `missed`. Run history uses `succeeded` for `done` and also includes `scheduledFor` (when an automatic run was due), `late` and `missedCount`.

`catchUp` (default `true`) can be given on creation and changed with `PATCH`. A prompt task may be created with `template` (`dailyBrief` or `weeklySummary`); its `title` may then be empty and its `prompt` left out, and `PATCH` with an empty `title` or a `null` prompt hands that part back to the template. A task reads back its stored `title` and `prompt` (empty and `null` while it uses the template) with its `template`. `PUT /api/interface-locale` with `{ "locale": "zh-CN" | "en-US" }` saves the interface language the user chose; the interface sends it when the language is switched.

The `createTask` tool takes `title`, `prompt`, `timeZone` and exactly one of `cron` or `runAt`, and creates a switched-on prompt task that follows the default chat model and has no folder. It waits for approval under every approval rule but **Full access**.

A conversation reads back with `task`: `{ id, model }` for a task's conversation, otherwise `null`. For a task's conversation `workspaceGrantId`, `approvalRule` and `ephemeral` are the task's and `assistantConfig` is `null`. `PATCH /api/conversations/:id` answers 409 to `assistantTemplateId`, `workspaceGrantId`, `approvalRule` or `ephemeral` for a task's conversation; change them on the task. A chat request for a task's conversation that names a model other than the task's is refused with 400.

## Verification

- [Task lifecycle](../tests/server/tasks.test.ts) covers schedules and clock changes, concurrent claims, settings, conversation ownership, approval waits, cancellation, restart and settlement without replay. Check [scheduler races](../tests/server/scheduler-fixes.test.ts) for overlapping polls and stale notifications.
- [Model access](../tests/server/model-access.test.ts) checks that an unavailable binding survives unrelated edits and that refusal at admission leaves both the conversation list and daily count unchanged.
- [Desktop migration](../tests/desktop/unified-task-migration.test.ts) converts to-dos and older schedules and moves a conversation's folder to its task.
- [Task UI](../tests/e2e/tasks-ui.spec.ts) covers creating, editing, running, pausing and deleting tasks. [Execution history](../tests/e2e/execution-history.spec.ts) runs the startup scheduler in a standalone service with an offline model and checks that a later manual run continues the same conversation.

Automated checks do not establish Windows notification display, Focus Assist, physical sleep and wake, or real-model behaviour. Check those by hand before a release.
