# Desktop terminal tool

RiA provides `runTerminalCommand` for [PowerShell on Windows](#powershell-selection) and dedicated tools for reading and editing project text. The model receives the ID and canonical path of the conversation's primary workspace and chooses tools for the request. PowerShell supports file operations and installed development tools subject to the conversation's approval rule and the Windows user's permissions.
It uses the same tool registry, assistant tool restrictions, approval workflow
and execution records as other chat tools. It is unavailable in the web runtime.

## Enable and use

1. Open the workspace picker above the chat composer and choose **Manage folders…** (or
   **Settings → Workspace permissions**), choose
   a working folder and explicitly grant access. Choosing a folder alone does
   not authorize it. These machine-local permissions apply across conversations.
   A granted folder is one the model may work in, terminal included: there is no
   separate step to enable the terminal. The page says, where the folder is added,
   that commands run as the current Windows user and the folder is not a sandbox.
2. Select the conversation's workspace with the same picker, to the left of
   **Execution records**. See [Conversation workspace](#conversation-workspace).
3. In the composer, left of the context-usage ring, the conversation's **approval rule** says what waits for you. See
   [Approval rules](#approval-rules). Each call may contain a complete script;
   approval covers the whole call rather than individual script statements.
4. In a conversation with a model that supports tools, ask for a command, for
   example: “Run `Get-ChildItem` in the workspace, list the files and explain the result.”
5. When a command waits for approval, check the PowerShell version and canonical
   working directory on the card above the **Workspace / Execution records**
   toolbar. The scrollable preview opens with the exact command. Choose
   **Collapse details** to close it and **View details** to reopen it.
   Queued approvals appear one at a time and each needs its own decision. Under
   **Full access** commands normally start automatically. Check the result of
   an earlier attempt before approving a [possible repeat](tool-trigger-unified-pipeline.md#repeating-an-action).
6. Choose **Execution details** to open the record for the command. Records stay
   closed until you open them and remain available under **Full access**. They
   show the PowerShell version, inputs, live stdout and stderr, exit code,
   status, sources and diagnostics. Use
   **Stop command** to stop a long command. Stopping a reply interrupts an attached
   foreground command. A [background command](#background-commands) can keep
   running after the reply ends. Stop it from its own card and check its exit
   status before repeating work.

## PowerShell selection

The first time the desktop service prepares the terminal tool for a workspace,
it selects the newest usable stable PowerShell (`pwsh.exe`) it can find.
RiA checks the machine's PowerShell installation records, numbered directories
under `Program Files\PowerShell` and the current user's registered Microsoft
PowerShell Store packages under `WindowsApps`. A name in the workspace, a
`PATH` entry or a Windows execution alias alone cannot select the interpreter.

RiA runs a short startup check without a profile or a user command. It checks
the reported edition, version and installation directory, skips unavailable
and prerelease builds, and compares versions numerically. If no stable
`pwsh.exe` passes, it checks the system's Windows PowerShell 5.1. If that
also fails, RiA reports that PowerShell is unavailable. Other workspace tools
remain available.

The model sees the selected version before it writes a command. The desktop
service caches a successful selection across conversations. Foreground,
background and interactive commands, sub-agents with terminal access and
scheduled tasks use the same interpreter. Restart the desktop service after
installing, upgrading or removing PowerShell to refresh the selection. RiA
leaves your system's default terminal unchanged.

## Approval rules

The [approval policy](../src/lib/approvals/rules.ts) combines the conversation's
rule with the tool's declared action. A task's conversation uses the task's rule.
The table describes the usual decision for a new action.
A [possible repeat during recovery](tool-trigger-unified-pipeline.md#repeating-an-action) can still
require confirmation under any rule.

| Rule | File edits (`editProjectFile`, `editProjectFiles`, `editExternalProjectFile`) | Terminal commands and file organization | Extension tools (MCP, HTTP) | Creating a task, saving a knowledge entry | Pictures (`generateImage`) |
| --- | --- | --- | --- | --- | --- |
| **Ask** (default) | Wait for approval of the shown diff | Wait for approval of the exact action | Wait for approval | Wait for approval | Made when your latest message asks for it, otherwise wait for approval |
| **Accept edits** | Written directly | Wait for approval | Wait for approval | Wait for approval | As under Ask |
| **Auto** | Written directly | Reviewed first; run without asking when the review allows it, otherwise wait for approval | Reviewed like commands | Wait for approval | As under Ask |
| **Full access** | Written directly | Run without asking | Run without asking | Done without asking | Made without asking |

Whether your latest message asks for a picture is judged by the same reviewer
model, from your own words only; see [pictures made in chat](media-library.md#pictures-made-in-chat).

Reading files, logs, the knowledge base or the web does not require approval.
This includes individual local files outside the workspace and in chats without
a workspace. Requested text, document excerpts or image pixels can go directly
to the current model even under **Ask**. A recursive filename search outside
the workspace asks you to confirm the name and folder under every rule.
An interactive question (`askUser`) waits for your answer under
every rule. Under **Full access**, extension tools can send email or data to the
services they connect to without asking; choose it only for work you trust the
model with. A new tool declares its kind of action and follows the same table.

### Auto

Under **Auto**, the [reviewer](../src/lib/approvals/auto-review.ts) checks
commands, file organization and extension calls through a separate
[internal model call](subagents.md#internal-sub-agents). A key or model access
refusal stops fallback. If the review cannot reach a decision, the action
waits for approval in chat. A [sub-agent](subagents.md#execution-and-reporting)
lists the action as unexecuted. The reviewer receives the following information.

- The user's own messages from the history prepared for the chat model, before
  RiA adds reference data. In the app, a follow-up adds the new question to saved
  history. Resuming an approval uses the saved history through the pending reply.
  Regeneration uses the saved question and preceding turns, excluding the replaced
  branch and its summary. The reviewer sees the first and latest three available
  user messages (up to 2,000 characters each), updates made during the task,
  a count of any omitted messages between them and up to 1,500 characters
  of a valid summary when earlier messages are omitted or covered by it.
  A model-written summary only provides context and never grants permission.
  Task sub-agents inherit the same user instructions and review context.
- The workspace folder's path, when applicable.
- The names and counts of tools whose results the assistant has read.
- The calls already made since the user's latest message (the last 20, with how many
  earlier ones were left out), each with its tool, up to 300 characters of input
  without RiA's own bindings, its outcome and any review decision. RiA builds
  this list from call records without tool output. The reviewer is asked to
  consider the combined effect of the proposed and previous actions.
- The command, PowerShell version and installation ID, and working directory,
  the file operation with its paths and any proposed new text, or the extension,
  tool and arguments. A proposed action longer than 6,000 characters is marked
  as truncated. An oversized file organization proposal goes directly to the user.

The reviewer is instructed to treat paths, tool names and action inputs as data
and answer **allow** only for work that plainly serves the user's request.
Organizing a file outside the workspace requires a clear request covering
the operation and its paths. Inside the workspace, the [review rules](../src/lib/approvals/auto-review.ts)
allow builds, tests, project scripts, installation of declared dependencies
and file changes the task calls for. Replacing a file during organization
requires an explicit request. Local Git operations exclude pushes, forced
resets and history rewrites. Unless explicitly requested, the reviewer
is instructed to ask before sending data off the computer, deleting outside
the workspace or deleting most of it, making system changes, reading
credentials, downloading and running code or running obfuscated commands.
Unclear actions also call for a decision. Only a valid **allow** can pass review.

Auto reviews terminal commands that read files too. For exact text, the assistant
can use the scoped `readProjectFile` tool without sending a shell command for
approval. The same applies to `readExternalProjectFile` for an individual local file.

Calls can share a review when their instructions, model, evidence, access check
and cancellation signal match. Each gets a verdict. A turn has at most one
review in flight, including delegated work. An **allow**
can be reused for the same action in the same conversation and workspace while
the request, history revision, summary, user messages and other actions in the
turn remain unchanged. Reuse lasts up to 30 minutes. An immediate repeat of
a successful `npm test` can reuse its review. A failed, cancelled, skipped
or denied attempt or an intervening action invalidates that reuse. RiA never
reuses an **ask**. Picture generation, file organization outside the workspace
and workspace operations that delete, overwrite or organize directories are
also ineligible for reuse. Every call still needs a current access check.

[Repeat checks](tool-trigger-unified-pipeline.md#repeating-an-action) run
before Auto review. A known nonzero exit code can lead to a new review on
the same model. If a command started but its outcome is uncertain, as after
a timeout, repeating it in the same reply requires user confirmation.
Each review call is [recorded](model-usage.md#call-attribution-and-admission)
and can incur charges. A review has 60 seconds including fallback.
While it runs the reply shows "Checking this step against your request…".

When a review waits for the user, the approval card says why ("Auto review: ..."),
or that the review gave no answer. Execution details show the review's decision
and reason for each reviewed call, and the execution record keeps them with the
call's input. In a scheduled task a call the review does not allow waits for
approval, as under **Ask**. Older builds and older backups do not know the `auto`
rule: restoring a backup that uses it needs this version.

The rule belongs to the conversation, so two conversations in one folder can work
under different rules. Choose it with the **Approval rule** picker in the composer, left of the
context-usage ring. It is there whether or not a folder is chosen yet; before the
conversation exists it names the default a new one starts with. It applies from the next tool call, including in a tool set built before the
change, and is restated to the model with the workspace on every request.
A new conversation starts from the default in **Settings → Workspace permissions →
Approval rule for new conversations**, which is **Ask** until changed; changing the
default leaves existing conversations as they are. A task's conversation uses the
task's own rule, set in the task form ([Tasks](tasks.md#what-a-task-decides)).

Re-granting or revoking a folder still invalidates commands approved before it, so
a command proposed earlier must be requested again.

Upgrading moves approval off the folders (`20261114100000_approval_rules`): a
conversation or task working in a folder that was set to full access gets **Full
access**; everything else asks. Folders whose terminal was off become usable for
commands, which still ask under **Ask**. Older builds cannot read the changed grants
table; rolling back means restoring the backup taken before the upgrade.

Approval continuations retain their server-issued run identities in the saved assistant message and appear as one request in execution records. Existing messages with one `runId` remain supported. Legacy rows without a link are joined only when one user-message window contains exactly one run and one saved assistant reply; ambiguous histories are not matched by title. Missing full details are labeled explicitly and existing step summaries remain expandable. No database migration or replay of old commands is needed.

Text/tool answer upserts in `saveChatMessage` save their complete command inputs, outputs
and pending approvals in one database batch, together with media-reference
cleanup and summary invalidation. The write does not keep an interactive
transaction open while a large message crosses the Prisma boundary. This avoids
its default five-second expiration rolling back a completed command's answer or
the next pending approval. Existing database acquisition and lock timeouts and
approval claim checks remain in effect. Persistence failures log
`chat.persist.failed` with a safe error code, without command or query contents.

Text-only keyed replacements bind the message body once in a parameterized
SQLite upsert, reusing the inserted value for an update. The message ID, role and
creation time remain stable on replacement; media cleanup and summary changes
remain in the same atomic transaction.

Conversations created from templates retain their tool allowlist. Add
**Run terminal command** to a custom template if needed. Legacy file-tool selections normalize to this tool. Old approvals for retired file tools cannot execute; send a fresh request and review its terminal command.

## Conversation workspace

Authorizing a folder and selecting it are separate. Authorization (**Workspace permissions**)
is a machine-wide standing permission; each conversation then selects at most
one authorized folder as its workspace in the picker above the composer. The
picker lists only active grants and offers **No workspace**. Choosing before the first message creates the conversation that
holds the choice. The choice is stored with the conversation
(`PATCH /api/conversations/:id` with `workspaceGrantId`) and applies from the
next message. It cannot change while a reply is generating, and sending waits
for a switch in progress.

The selected workspace supplies project instructions and the folder for commands
and project-file operations. Every request restates it to the model
with the latest user message. Earlier tool calls in other folders are historical
evidence after a switch. Without a selection, the model asks the user to choose a workspace.

Execution checks the selected workspace before preparing an edit or command and
again before running it. An approval stays bound to its original directory, grant
revision and command or diff. If the folder falls out of scope, the action is
refused before the approval is claimed. Choose the folder again or reject the
pending action and send a fresh request. Withdrawing a grant
clears it as the workspace of every conversation that selected it. Like grants,
the selection is machine-local: workspace backups omit it and conversations
restored from a backup have none. Conversations from before this change start
without a workspace until one is selected.

## Authority and limits

Granting a folder is what lets commands run in it; choosing it as a conversation's
workspace is what lets that conversation use it, and the conversation's approval
rule decides what waits for you. Commands run as the current Windows user. The working directory is **not a filesystem or network sandbox**;
a command can access files outside it or start programs. There is no file-extension or fixed-operation allowlist for PowerShell. Do not put credentials into commands.
The terminal prepares an environment at each command launch. It keeps the
inherited `PATH` order and appends missing Windows system and user paths.
PowerShell ignores quoted entries, so a quoted launch entry leaves room for
the corresponding unquoted Windows setting. PowerShell resolves executables
through its normal lookup rules. Use an
explicit executable path such as `& './.venv/Scripts/python.exe'`, or activate a
project environment in the same command that uses it. Each call starts a fresh
shell, and a running background command keeps the environment it started with.

### Checking which tool PowerShell will use

Ask RiA which program a command such as `node` or `python` resolves to in the
selected folder. In place of a script, `runTerminalCommand` accepts
`inspectTool: "node"` or up to eight distinct bare names such as
`inspectTool: ["node", "npm", "打包"]`. The same approval rules apply. The
preview lists all names in order. One fresh foreground PowerShell looks up
each name separately, even when several names resolve to the same program.
A lookup cannot declare output files.

For each name the result lists the first match and up to seven alternatives
among loaded commands and executables on the search path. A list request
returns one entry per name in `toolResolution.tools`, with a null `selected`
for a miss. A single string keeps the fields directly on `toolResolution`.
The result identifies whether a matching
directory came from the launch environment or Windows system or user settings
when that source is known. Relative search paths use the approved working
directory. A missing match is limited to this lookup. An unloaded module
or a different shell can give a different result.

To investigate a specific setting, include up to eight distinct non-sensitive
names in `inspectVariables` alongside `inspectTool`. The preview lists the
requested names. PATH is already covered by each executable's `pathSource`.
Including `PATH` in the list is optional and gives the same per-entry evidence.
RiA shares the other settings' sources across the lookup without returning
their values or the full search path. A location match means the entry lies under the requested
directory. It cannot establish which program a wrapper starts. Asking for a
setting leaves the environment unchanged.

RiA keeps the original output on the terminal card and in history. When the
structured result already contains the same discovery lines, the model
receives one copy. A large batch prioritizes the first match for each name
and marks omitted alternatives. If even those exceed the preview budget,
RiA falls back to the regular output preview. Unexpected output and errors
remain available.

RiA can read relevant project declarations separately with `readProjectFile`
when permitted. The lookup skips that step and does not run the candidate or
load its module. Checking an actual version requires a separate authorized
command. A fresh check cannot establish what an earlier build ran on its own.
RiA can suggest an explicit path or same-command activation without installing
software, changing settings or retrying the failed command.

Earlier lookups may include version declarations in saved results. Pending
approvals for those lookups have expired. Reject one and ask RiA to prepare a
new lookup to review its scope.

### Environment settings

RiA reads eligible Windows system variables and standard runtime settings at
each launch. A Windows user setting takes priority over the matching system
value. For standard runtime settings, values already in the launch environment,
including an active virtual environment or MSVC `INCLUDE`, `LIB` and `LIBPATH`,
take priority. RiA expands references in expandable registry values and keeps
plain registry strings literal. Set project-specific variables explicitly in
the command or use the project's own initialization script.

Variable values go directly to the command process. RiA service configuration,
provider credentials and variables with sensitive names are
excluded. A command can still read resources available to the Windows user and
anything it explicitly prints becomes terminal output.

Each command starts a fresh process of the selected PowerShell without a
profile. RiA filters other PowerShell installations' built-in `Modules`
directories from the inherited `PSModulePath`. It keeps the selected
installation's modules and preserves the order of custom module directories.
This also lets Windows PowerShell 5.1 load its own built-ins when
[PowerShell 7 starts an intermediary process](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_psmodulepath#starting-windows-powershell-from-powershell-7).

RiA captures stdout and stderr separately. A script that merges them with
`2>&1` can trigger `NativeCommandError` under Windows PowerShell 5.1's
[error handling rules](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_preference_variables#erroractionpreference)
and RiA's `$ErrorActionPreference = 'Stop'`. This can interrupt the script
even when the native program would have exited successfully. For errors the
wrapper catches, stderr identifies the PowerShell version, the stage
(`startup`, `parse` or `execute`) and the error type. RiA preserves the approved
script and its redirections. It never switches interpreters to replay a failed,
cancelled or timed-out command, or a command whose outcome is unknown. Check
the output and any effects before requesting another attempt.

Shell variables and directory changes do not persist between calls. Standard
input is closed by default. With `interactive: true`, the command runs in the
background. Its card lets you send lines, close input or stop the process.
Reloading the page reconnects to the running process. Restarting the service
ends the session. Input is excluded from the chat transcript, but programs
can echo it to their logs. Avoid secrets. Administrator prompts and programs
that require a pseudo-terminal are unsupported. Scheduled tasks and sub-agents
cannot start interactive commands. The command's output is formatted inside the run (`Out-Default`), so
objects printed as a table (for example `Get-ChildItem | Select-Object Name,Length`)
reach stdout before the process exits; the exit code still follows the command
(`$?` and `$LASTEXITCODE`). There is no terminal-specific command character limit. Scripts travel
over a UTF-8 pipe rather than command-line arguments or environment variables,
avoiding Windows length limits. The chat endpoint has no request-body byte limit,
including approval continuations and later messages carrying terminal history.
It bypasses Proxy's bounded body clone and authenticates in the route before
reading the body. Other endpoints retain their existing request limits. Model
context/output capacity and available machine memory still apply. The
terminal command has no time limit unless one is named. The model may give a
command `timeoutSeconds` (up to 24 hours), meant for servers, watchers and calls
that may hang; at that limit the command and its ordinary child processes are
stopped and the result says `timed-out`, with the output so far. The limit is
part of what is approved and is shown with the PowerShell version on the approval card
and the result. In a conversation a command without one runs until it exits or
the user stops it. In a scheduled task, where nobody can stop it, a command
without one is stopped after an hour. A command also ends when the request is
cancelled or permission is revoked. New execution stages have no step-count,
failure-count or aggregate duration cap (see [Execution history](execution-history.md)
for retries). There is no cap on how many commands run at once, background ones
included.

Each new command gets its own terminal session, including commands issued after
stopping an answer and continuing the task. Terminal call arguments replayed to
the model omit their saved approval binding. A pending approval covers one
launch with the original PowerShell installation and version. RiA checks that
identity when resuming an approval and again before launch. If the installation
has changed or disappeared, RiA stops the launch and checks for an available
interpreter on a new request. An older approval with no recorded interpreter
cannot authorize a launch. Reject a stale approval and request the command
again. Historical results retain their recorded version, if any.

`runTerminalCommand` defaults to the workspace root. For a package or test suite
with its own directory, pass `cwd` as a workspace-relative path. The approval,
PowerShell process, execution record and saved log use the resolved directory.
Read a subdirectory with `listProjectDirectory` and use the returned
`instructions.instructionsVersion` when it has applicable `AGENTS.md` files.
RiA checks the grant, directory identity and instructions again before launch.
When a command or file change was allowed automatically, RiA rechecks the
conversation rule and the execution's remaining permission after waiting.
Changing the rule can prevent a queued operation from starting.
Commands use the Windows user's process permissions.

### Background commands

A command started with `runInBackground` returns its ID once the operating
system confirms that the process started. Stopping the answer before handoff
also stops the launch. A launch error appears as a failed command.

Approval is the same as for any command. The approval card and result say
"In the background". After handoff the command can outlive the answer. Its
card stays live with its own **Stop command**, and the call's summary reads
"Started in the background". The model follows it with
`checkTerminalCommand`, which returns the status and only the output printed
since the last check (`omittedBytes` counts what was dropped between checks,
readable through `readTerminalLog`) and can wait up to 10 minutes for the command
to end. With `waitForOutput`, the same wait ends when the chosen stream contains
the case-sensitive literal, or when the command exits. A match includes the
command's log ID, stream and original 1-based line and UTF-16 column. Pass
the line as `startLine` and the column as `startColumn` to `readTerminalLog`
to see the match even in a long line. Filtered searches keep the matching text
in their excerpts. A match can
arrive while the command is still running. `status` and `exitCode` show its
process state, and the command and source output establish the verification scope.
After a new approval, pass the original file change's `runId` to
`readProjectDiff` with `scope: "run"` to review those writes.
When the deadline passes or the log is incomplete, the result reports that
condition. Cancelling the wait leaves the process running. The model ends it with
`stopTerminalCommand`, which needs no approval. Both reach only the
conversation's own commands. When a background command ends before the model
has checked it, the next request's context says how it ended; commands still
running are listed there on every request. A background command ends when it
exits, is stopped, reaches its `timeoutSeconds` (in a scheduled task, the
one-hour default), its folder is revoked, its conversation is deleted, or the
app exits.
Captured output is limited to 64 KiB: the beginning of the command's output plus
the latest 8 KiB of each of stdout and stderr, so a build or test summary at the
end is kept. An explicit marker states how many bytes in between were omitted.
Output and command text are saved with the chat and sent to its model.

The model sees up to 16 KiB of output per command, check or stop result. The preview
keeps the beginning and end of each stream and identifies omitted bytes and how to read
them (`src/lib/terminal/model-output.ts`); the card, the execution record and approvals keep
the capture. Compared with a real model on a test log whose one failure sat in the middle,
16 KiB found the failure every time with about a quarter of the input, while 64 KiB hid the
gap and the model reported no failure. Earlier results are replayed to the model the same way.

Process status and exit code record how each command ended. The model interprets the
command and its captured stdout and stderr in the scope of the user's request. A zero
exit code can accompany a reported failure, and a failure-looking line can be a quoted
report. If the preview leaves out evidence needed for a conclusion, the model can read
the relevant log tail or line range. It can also verify a produced artifact directly
with its file tools and describe any uncertainty that remains.

For long logs, `diagnostics: true` locates candidate diagnostic and summary lines using
the same original line numbers as an unfiltered read. Use the surrounding source lines
to establish whether a match is relevant. Filtering can miss important lines.
Both live and historical tool results preserve the process status and log reference.
Historical excerpts identify themselves as partial and retain selected raw lines.

RiA follows the pattern of providing bounded output alongside process state and making
the rest available on demand.
[Codex execution output](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/context.rs) · [Claude Code output limits](https://code.claude.com/docs/en/tools-reference#output-limits)

Background commands save stdout and stderr from launch. Foreground commands save
a log when output exceeds the model's preview (16 KiB). The result carries a `log`
reference with byte counts and `complete`. Logs live in the cache folder under
`terminal-logs/<command id>`. [Data and cache location](data-location.md)
The
`readTerminalLog` tool, available wherever `runTerminalCommand` is, reads a 1-based
line range or, with `tail: true`, the last saved lines. Both reads return up to 400 lines
and 48 KiB per call. Case-insensitive searches and diagnostic lookups return up to 50 matching lines. Page and
filtered reads continue at `nextLine` when present. Saved tool results and
their historical excerpts carry the reference so a later turn can recover it
from conversation history and read the omitted middle. A log is marked incomplete
if output exceeds 64 MiB per command or a write fails. The command result is
unaffected. Reading requires the folder to
still be granted. A folder's logs are deleted when its permission is
revoked or re-granted; logs are also removed with their conversation,
after a workspace restore, after seven days, and oldest first beyond the 512 MiB
retention budget. Logs of commands still running are not removed for space. Logs are not part
of workspace backups.
The complete command is stored in the tool input; tool results contain status,
output and file changes without echoing the script. This avoids duplicating large
commands in every saved message and continuation request. Live session responses
still include the command, and older chat results containing it remain readable.
Terminal results are not automatically saved as knowledge or memory.

Each Windows terminal command has its own Job Object. When the command ends,
Windows stops the remaining processes in that job, including ordinary workers
whose launchers have already exited.

For Microsoft Store PowerShell, RiA starts a supervisor and a worker using
the same selected executable. Both discovery and approved commands load the
precompiled supervisor from the service installation by absolute path.
The assembly and its SHA-256 digest ship in one resource. RiA checks the
digest for corruption and verifies the protocol version before the worker
can read a script. A missing or invalid supervisor fails that launch. RiA never
looks for a replacement in the workspace or on `PATH`.

The supervisor creates the worker in the job
with the Windows desktop app policy that keeps child processes in the package
environment. Only the worker reads and runs the approved script. If Windows
cannot apply the required startup attributes, the script does not run.
A separate control pipe signals a stop, timeout or service exit and leaves
standard input available for interactive commands. Other PowerShell installs
use a parent-process watcher. Processes started through an external service
or explicitly detached from the job can outlive the command.

The process-local session table retains finished records for up to 30 minutes
and evicts finished entries to keep the table within 32 records. Running
commands remain active even when their count exceeds 32. A finished terminal step's execution record
keeps its process status, numeric exit code and saved log reference so a resumed
turn can use them even if the reply was interrupted before it was saved.
After expiry, eviction or restart, `checkTerminalCommand` can read the saved exit
of a background command in its original conversation. RiA checks the current
workspace and authorization revision before suggesting a saved result or
retained log in an expired command's notice. The card labels the historical
result. With `historical: true`, `stdout` and `stderr` hold up to the last
440 characters of each stream. `newStdout` and
`newStderr` are empty. A retained log can supply more output through
`readTerminalLog`. The saved result cannot resume a wait, accept input or
stop a process. A launch
without a saved result has an unknown outcome. Use **Continue this execution** in [execution records](execution-history.md#chat-tool-details)
to resume the original task after other turns. Restoring a portable
backup revokes directory permissions, including terminal permission, so old
approvals cannot execute against restored grants.

A successful status check can report a failed process. Chat and delivery
track that exit once per command ID. A successful retry of the same command
with the same options and authorization clears the unresolved command warning.
Earlier attempts stay visible. A stopped retry leaves the failure unresolved,
and files changed during any attempt still need verification.

The isolated test runtime uses PowerShell on Windows and a non-interactive `sh`
process group on other platforms to exercise CI contracts. This does not enable
terminal execution in non-Windows production builds.

## Project file tools

Project file tools use the conversation's granted workspace. Assistant templates
can enable **Read project file** to browse, search, and read, and **Edit project
file** to write under the conversation's approval rule. Terminal commands have
their own selection. Older templates and conversation snapshots keep the file
tools they previously received through the terminal selection.

Workspace file tools accept `src/main.ts`, `./src/main.ts` and
`.\src\main.ts` for the same file. Directory tools also accept `.`, `./`
and `.\` for the workspace root. Use `.` segments only at the start.
Parent segments (`..`), paths outside the workspace, links that escape it
and protected files remain unavailable.

- `listProjectDirectory` lists one directory level and labels files, directories,
  and links. Continue with `nextOffset` and the directory `version`. Restart at
  the first page if the directory changes.
- `searchProjectFiles` can combine a basename pattern (`namePattern`), file
  types (`extensions`) and path filters. Each of `includeGlob` and `excludeGlob`
  takes one pattern relative to the search `directory`. Use `/` or `\` between
  path segments. Within a segment,
  `*` matches any sequence and `?` matches one character. A `**` segment spans
  zero or more directories. A trailing `/**` selects descendants of a directory.
  For example, set `directory` to `packages/app`,
  `includeGlob` to `src/**/*.ts` and `excludeGlob` to `**/*.test.ts` to
  search TypeScript sources under `packages/app/src` while skipping test files.
  Files must meet every supplied filter. Exclusions take priority before content
  is read.
  For a case-sensitive text search, pass the exact text in `literal`. Set
  `regex` to `true` to use a single-line ripgrep pattern in that same field,
  such as `^export +function`. Omit the surrounding slash delimiters. The
  default ripgrep engine supports zero-width matches such as word boundaries,
  and rejects lookaround and backreferences. Use line anchors `^` and `$`.
  Whole-input anchors `\A` and `\z` and disabling line mode with `(?-m)`
  are unsupported. If a pattern produces too much
  output, narrow the pattern or limit the files searched.
  Results give workspace-relative paths, and text matches include a line,
  UTF-16 column, snippet, and file hash. Searches skip
  links and common generated directories such as `node_modules` and `.next`.
  While `nextCursor` is present, continue with that `cursor` and the same
  `grantId`, even after an empty page. Each cursor advances once and remains valid
  for up to two minutes in the same conversation and local server. Start a new
  search if the cursor expires or the active directory or file has changed.
  A reply can count a paged search as complete when it follows every cursor
  under the same grant and reaches a clean end. A gap or a final `incomplete`
  result leaves the search unverified. The latter reports unavailable or skipped
  entries, such as files larger than the read limit. This is a live search, and
  each text match carries the hash of the version it came from.
- `navigateProjectCode` is a read-only companion to workspace file reads. It uses
  the bundled TypeScript language service for the lowercase extensions
  `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`.
  For `definition` or `references`, pass a path and the 1-based line and UTF-16
  column of the symbol. Pass the search hit's hash as `expectedHash` to reject
  stale positions. Returned ranges have an exclusive end. References can include
  declarations and other consumers of a renamed import. For `diagnostics`,
  omit the position and request the file again
  after edits. The result includes the target hash and a snapshot version.
  Each call checks an in-memory snapshot against the current workspace before
  returning. It uses the nearest tsconfig.json, including path aliases, or
  strict ES2022 settings by default. It reads JS and TS sources, tsconfig*.json
  and package.json within the grant. For up to 32 imported package names it
  checks declarations under the workspace root's node_modules and @types,
  with an additional cap of 2,000 entries and 8 MiB for dependencies.
  It skips links, never loads workspace plugins and stops the worker after
  each call. By default, `editProjectFile` returns up to ten diagnostics for
  the saved JS or TS file. For intermediate edits, `deferDiagnostics: true`
  skips this optional check. The receipt reports `diagnostics.deferred` and
  no check is queued. Batch edits also omit automatic diagnostics. To verify
  related changes, request diagnostics for affected files, including consumers,
  with their latest hashes. A failed check leaves the saved edit intact.
  Do not repeat a successful write to retry diagnostics.
  Missing dependencies can produce extra errors or incomplete results.
  Diagnostics also report `partial` when a file skips type checking.
  Treat `partial` or `truncated` as incomplete. Confirm project-wide conclusions
  with the project's checks when available. Analysis is limited to 5,000
  directory entries, 8 directory levels, 32 MiB of input and 15 seconds.
  A query returns up to 80 locations or diagnostics and searches references
  across up to six projects. Use file search and reads if analysis is unavailable.
- For a Jupyter v4 notebook, request `notebook: { startCell: 1, count: 10 }`
  to read cell sources and saved output counts. Pass `cells` with one-based
  `cell` and replacement `source` to edit up to 30 cells in an existing file.
  Only source tokens change. Metadata and outputs remain intact. Saved outputs
  may be stale. RiA does not run cells. Notebook mode accepts up to two million
  characters and 10,000 cells, with 32 KiB per cell preview page.
- For text without a BOM, RiA recognizes UTF-16 by repeated ASCII byte pairs.
  Use an explicit `encoding` for ambiguous UTF-16LE/BE, GBK, Shift_JIS or
  Windows-1252. Repeat the encoding when editing. Unrepresentable changes
  are refused. Search still requires UTF-8 or BOM-marked UTF-16.
- `readProjectFile` reads UTF-8 and UTF-16 text by 1-based line range (default 400,
  at most 2,000 lines and 64 KiB per call, continuing at `nextLine`). It returns
  numbered lines, the encoding, line-ending style, BOM and a 16-hex-digit content hash.
  Pass `startLine` and `startColumn` to open one line at a search match or resume
  at its `nextColumn`. Supply `expectedHash` to keep the continuation on the
  same version. If the file changes, the read returns a conflict. To use the new
  version, reread without the old hash and use the returned hash for subsequent
  ranges or edits. Empty files and positions outside the file are reported separately.
- In an authorized workspace, ask to read a PDF page as embedded text, a page image,
  or locally recognized OCR text. Page images require a model that accepts images.
  OCR results include the page number and a confidence score. Ask for an SVG as
  an image to render supported static shapes and text, or read its source as text.
  SVG previews accept inline `style` attributes and embedded `<style>` rules for
  static paint, strokes, opacity, clipping, visibility and text. Use simple
  element, class or ID selectors, combinations such as `rect.status`, or
  comma-separated lists. The total style budget is 32,768 UTF-16 code units and
  256 selectors per image. Only local fragment references such as `url(#shade)`
  are supported. Scripts, linked resources, at-rules, dynamic styles, complex
  selectors and unsupported declarations stop rendering. The source remains
  readable as text. A source label alone does not establish that it is visible.
- Ask for a worksheet and range to read XLSX cells, or a range to read CSV as
  cells. XLSX defaults to the first sheet and `A1:L20`. A range can contain up to
  40 rows and 20 columns. CSV can also be read as raw text.
  XLSX cells retain their stored `value`. A separate `display` gives formatted
  dates, times, elapsed hours, amounts, percentages or custom numbers. For example,
  a percentage can have `value` 0.125 and `display` "12.50%". The reader follows
  the workbook's 1900 or 1904 calendar and uses English month names, US separators
  and US conventions for built-in currency styles. Explicit currency symbols,
  quoted units, digit padding and positive, negative and zero sections are supported.
  General cells omit `display`. A hidden value can have an empty display string.
  A null display means the format could not be reproduced, for example a fraction
  or a conditional number code. Color, column widths, conditional styling and
  cell alignment are outside the text preview. Formulas and their saved results
  are shown separately. By default only the saved cache is read. Set
  `table.recalculate` to compare the cache with an independent numeric
  calculation. Arithmetic and SUM, COUNT, MIN, MAX and AVERAGE can use internal
  sheet references and ranges. The selected sheet and up to seven other
  sheets are indexed, within 50,000 cells. Unsupported expressions, cycles,
  missing sheets and calculation limits are reported separately. Results use
  JavaScript numeric precision. A different result alone cannot prove a stale
  cache. No external links, macros or workbook writes are involved.
- `editProjectFile` accepts one of `edits`, `content` or `format`. The model passes
  the hash from its read as `expectedHash` (omitted only to create a file whose
  parent folder exists). For a context patch, include `contextBefore` or
  `contextAfter` in an edit. The exact concatenation of the supplied context
  and `oldText` must occur once in the original file, whitespace included.
  Only `oldText` changes. Use an empty `oldText` for an anchored insertion.
  Context can be shared across edits. Overlapping changes and concurrent
  insertions at the same offset are rejected. Use `replaceAll` only for
  context-free replacements. All edits in the file are applied together.
  A file keeps its encoding, line endings and BOM.
  New text files are written as UTF-8. The service stages the replacement in the
  same folder, checks the version it is replacing, and leaves a newer save in place.
- Set `format` to `typescript` to request formatting of an existing JS or TS
  file (including JSX, TSX, CJS, MJS, CTS and MTS). This uses the bundled
  TypeScript formatter with two-space indentation in an isolated worker.
  It never invokes repository plugins, hooks or scripts. Formatting requires
  consistent LF or CRLF endings, valid syntax, at most one million UTF-16
  code units, a complete preview and a recoverable checkpoint. If already
  formatted, the tool reports that no change is needed and writes nothing.
  Formatting and contextual edits also use the existing single-file approval
  rules outside a workspace. Reread after edits to obtain the current version.
- `readProjectDiff` lists staged, unstaged and untracked files for a Git repository
  whose root and metadata are in the authorized workspace. Specify `path` for a
  file's diff. The review uses the HEAD tree, index and on-disk bytes, without
  running Git filters or external diff drivers. The comparison consults Git's
  per-file line-ending attributes. Files that need unsupported conversions are
  marked unverified. A missing Git installation, unavailable
  repository or bounded preview is reported. The `run` scope works in ordinary
  folders too and shows net writes with attributable, active undo records for
  the current run or a known run in this conversation.
- `editProjectFiles` previews related edits to two to eight files under the
  conversation's approval rule. Each edit uses the same input as `editProjectFile`.
  RiA checks all the targets before writing and applies them in the supplied order.
  A conflict or interruption stops further writes. The result lists the completed,
  skipped and uncertain items. Use the edited-files card to review and undo
  individual writes. If the chat result was interrupted, open the execution record
  to see the saved progress and available undo records.
- `organizeProjectFile` creates a directory or copies, renames, moves or
  recoverably deletes files. Use `additional` for up to seven further operations.
  Set `recursive` to handle a directory tree and `overwrite` to explicitly
  replace a regular file. Directory destinations must be new. The preview
  binds up to 48 entries, eight levels of subdirectories and 32 MiB including
  overwritten files. Linked entries and trees containing nested AGENTS.md
  are refused. Check progress before retrying interrupted work. Checkpoints
  cover files only. Empty folders and folder attributes have no automatic undo.
  It follows the terminal approval rule.
  Ask and Accept edits require confirmation, Auto reviews the operation, and
  Full access runs it directly. Parent folders must
  already exist, and destination names must be free unless overwrite was requested. Rename stays within the
  source directory. Rename and move verify the destination copy before removing
  the source. Undo and redo link each moved file to its old path, including
  moves that replace another file. A conflict at either path blocks that pair.
  If only the copy succeeded, undo checks that the source still holds the
  copied contents. Older workspace checkpoints without a recorded link remain
  independent. File recovery uses saved contents and permission metadata. On
  Windows this includes the owner, group, access rules and integrity label.
  Undo and redo leave a file in place if its recorded permissions changed.
  Folder creation has no automatic undo. Windows files with named data streams
  are declined.

The diff is computed by the service from the file on disk when the model proposes
the edit, and is what the approval card shows under **View details** with the path and
added/removed line counts. The approval is bound to the folder permission
revision and to the hashes of the content before and after the edit. If the file
or permission changes after the proposal, the edit is refused, including after
approval, and the model is told to read again. A missing, ambiguous or
overlapping `oldText`, a stale hash or a change that makes no difference is
reported before approval. Conflicts identify the file and, when a useful match
exists, give the model line ranges to reread. Edits within the service are
serialized per file. If a workspace edit is saved and its previous version or
undo record could not be stored, the edited-files card explains which recovery
step failed.

Paths may be relative to the workspace or absolute within it. Dot-named configuration such as `.github` and
`.gitignore` is available; `.git` internals, `.env` files other than
example/sample/template/dist variants, SSH/cloud credential folders, `.npmrc`,
`.netrc` and key or certificate files are refused, including through links.
This keeps credentials out of ordinary reads; it is not a boundary, because the
terminal itself can reach them. Text edits refuse binary files, unsupported
encodings and files over 8 MiB. Use `runTerminalCommand` to run programs. Exact
edits appear in the files-changed summary and execution records with their diff.

### Files outside the workspace

To inspect an existing local text file, PNG, JPEG, WebP, GIF, searchable PDF or DOCX in chat, paste its path, use the desktop file picker, or describe the filename and its location. Type `@` in a conversation with a selected workspace to choose a file or folder and include a bounded preview with the message. RiA reads the requested content directly, including in a conversation with no workspace. The path and purpose are visible in the execution record.

A model can accept pictures in user messages yet receive only a receipt from a file tool. [Step preparation](../src/lib/chat/step-images.ts) sends pixels from the read only if the current model accepts pictures in tool results, access and file version checks pass, and the image fits the remaining budget. For animated WebP and GIF, RiA sends the first frame and labels it. The saved source reference lets you preview the checked frame or open the original from the desktop. A follow-up starts with historical references. The model can request fresh pixels with the appropriate file tool, subject to current access and version checks. Local references for chat image edits still require the explicitly named, unchanged original.

PDF reads return excerpts with page numbers and DOCX reads return excerpts from the document text. Both can continue at the returned position. Scanned PDFs without searchable text need OCR first. The read limit is 8 MiB per file and 25 megapixels per image.

If project instructions exceed a file or directory limit, RiA identifies the
affected path. If complete instructions do not fit the model input, reduce the
instructions or choose a larger context. You can also send the draft for one
chat-only turn without tools, project instructions or automatic file reads.
The workspace selection and pending approvals stay in place.

Within a selected workspace, directory listings and file reads show the applicable nested `AGENTS.md` files in parent-to-child order. An edit in that directory uses the shown instructions version. If those instructions change before approval or publication, RiA asks the model to read them again before it proposes another edit.

In a chat without a workspace, you can read and edit an existing text file.
A read sends the requested range directly to the model. A text edit requires
a successful read of the same file version in this conversation. Reading a file
does not select its parent directory or grant folder access. Folder operations
and terminal commands still require a selected workspace.

For a supported local text file, describe it
in the chat, for example “Add the date to the title of the meeting notes on my
Desktop.” Each filename search outside the workspace covers one folder and its
subfolders. Specify Desktop, Documents, Downloads or an exact absolute directory
path. Confirm the filename and folder for this search under any approval rule.
If the location is unclear, send the filename and folder in the same message.
RiA never defaults to scanning all three folders. The search returns only
matching names and paths. When several files match, choose which one to use.
If the scope is too large, give a more specific filename or location.

You can also paste the absolute path or use **Choose a local file path** in the
desktop composer to put that path in your draft. The task uses `readExternalProjectFile`
to read the file and `editExternalProjectFile` to apply a specific diff.
Under **Ask**, the approval card shows the full path and diff before writing.
**Accept edits**, **Auto** and **Full access** apply the verified edit directly.
If the entire diff cannot fit in the 60,000-character
preview, the file stays unchanged. Split the edit into smaller changes or
edit the file manually. After the decision, RiA continues the same task.

RiA matches each decision to the conversation, tool call, requested operation
and file version. You can resume a pending request after refreshing or restarting
the app. Selecting an unrelated workspace leaves a new single-file request valid.
When the chat resumes, the model receives the current workspace selection.
If the target becomes part of the selected workspace, use the workspace tools.
Pending reads saved by earlier versions still wait for the original decision.
If the file changes, read it again before editing. External edits and their undo and redo respect the file's read-only
attribute. When replacing an existing Windows file, RiA preserves its owner,
group, access rules, mandatory integrity label and named data streams. If it
cannot verify that the replacement preserves them, it leaves the edit unapplied.
If recording an external change fails after publication, RiA tries to restore the
previous version. The result reports whether it restored the file or needs you to
check the latest version. A concurrent save is preserved, with the prior copy kept
beside it if the prior copy cannot be restored.
The files-changed list shows the parent directory and labels the file as local
or outside the workspace. Undo and redo check the recorded content and, for new
individual file edits, the file identity. This protects a replacement file even
when the bytes match. If an editor saves through an older file handle while
RiA prepares an undo or redo, RiA checks the original again before replacing it.
If the original changes after replacement while the operation is being recorded,
RiA keeps it beside the published file as `.ria-undo-*.aside` and logs its path.
Compare the two files before removing the retained copy.
In a project chat, the selected workspace and its project
instructions still apply to project operations. PowerShell continues to use the
authority of the Windows user.

### Organizing individual local files

With no workspace selected, or when either path is outside the workspace,
`organizeExternalProjectFile` can create a UTF-8 text file, copy a file, rename
it in the same directory, move it or delete it with a recovery checkpoint.
The parent directories must already exist and destinations must be unused.
File organization follows the command rule. Ask and Accept edits show the
operation, full paths, size and any proposed text for approval. Auto reviews
the operation and asks you if the review fails, is inconclusive or cannot
include the whole proposal. Full Access runs it directly, including deletion.
Organizing a file does not authorize the directory or send the source contents to the
model. Workspace instructions still apply to an endpoint inside the project.

Existing files are limited to 8 MiB. Files with named data streams are excluded.
On Windows, a copy or move stops if the destination cannot preserve the source
permissions, including when the two folders inherit different access rules.
For a move or rename, RiA checks the new copy and permission to continue
before removing the source.
If only the copy succeeds, check both paths and the individual results before
continuing. A completed move links the two paths for undo and redo. A changed
file, a replaced parent or a conflict at the restoration path can block recovery.
Recovery depends on retained checkpoints. Keep independent backups of important files.

## Files changed by a reply

After the assistant finishes, **Recently edited files** lists writes recorded by
the file tools. When the reply also includes differences observed during a
terminal command, the card is titled **File changes**. Each row shows a relative
path, created/modified/deleted status and a line-count or size summary. Repeated
changes in the reply are merged; creating then deleting a file leaves no net row.
Three compact rows are shown initially, with an expand control for longer lists.
Approval pauses and active generation do not display a completed change card.

Each terminal command compares workspace snapshots before and after
execution, including failed commands and stopped commands that wrote files.
Reads and unchanged files are omitted. File contents are hashed (files up to 8 MiB
also get a UTF-8 line count) without keeping file text in memory. Each folder's
last walk is remembered for the four folders most recently used, so a later walk
reads only files whose size or times changed; choosing a folder as a
conversation's workspace reads it in the background, so its first command does not
wait for a full read. A rename appears as deletion plus creation.
Results are part of the existing tool output, so they survive chat reload,
service restart and backup without a separate store or database migration.
Older results without observations remain readable without inventing file lists.

Observation covers the selected workspace, even when the command starts in a
subfolder. It skips junctions/symlinks,
`.git`, `node_modules`, `.next`, `.venv` and `__pycache__`. Each walk considers up
to 100,000 entries for up to 10 seconds and reads up to 1 GiB of changed files. At
most 100 change rows are shown per command.
These are observation budgets, not command input or execution restrictions.
Interrupted, unreadable or truncated observations are explicitly labeled as
partial. Partial walks do not treat an unobserved file as proof of absence.
Concurrent manual edits or writes from other programs can appear in the same window.
The snapshots supply observations for the card and preserve no file contents for undo.
Revoking permission prevents a new post-command observation.

### Checking an output file

A complete change list includes a 16-digit hexadecimal content hash for each
created or modified file. RiA can match a subsequent workspace read to that
version. A later edit or removal invalidates the earlier check.

For an archive or another output that the file reader cannot inspect, the model
can send a separate foreground validation command with `verifyFile` set to the
workspace-relative path. The command should test the contents, exit with an
error if validation fails and print the full SHA-256 digest of the tested bytes
on its own line on success. RiA checks for a single digest, complete output,
successful exit and matching snapshots of the nonempty file before and after
validation. A `matched` result identifies the file version. The checks the
command actually performed determine whether the output works.

### Restoring selected changes after a terminal command

On a completed reply's **File changes** card, open the diff beside a file
observed by a terminal command. This also works when checking or stopping a
background command returns its final file changes. The comparison uses the
file on disk now. It can include edits from before, during or after the
command. Review the removed and added lines in each block. Nothing is selected
initially. If a block mixes changes you want to keep and discard, leave it
unchecked and edit it manually.

For tracked files the proposed text comes from the Git index. Review staged
changes separately with `git diff --cached`. Restoring writes only the chosen
blocks to the working file and leaves the index alone. For an untracked file
or a workspace without Git, RiA looks for an available pre-edit copy retained
by a file tool in this conversation before the command started. Check the
displayed checkpoint time. It may be older than the command's starting state.
Files without a usable source require manual recovery.

If the command reported a deletion, the preview can offer the whole file as
one block. The path must still be missing and its parent directory must still
exist inside the workspace. Restoring writes the exact bytes from the index
or checkpoint. RiA creates the file with default permissions and does not
restore the deleted file's permissions.

The preview supports UTF-8 and BOM-marked UTF-16 text up to 2 MiB and 50,000
lines per side. Restoring blocks preserves the working file's encoding, BOM
and line endings, even when LF and CRLF occur in the same file. Inserted lines
use a nearby line ending. Switching between LF and CRLF alone produces no
block. Adding or removing the final newline does. Conflicted index entries,
custom checkout filters and excessively complex or large diffs cannot be
applied here. The preview is limited to 256 blocks and 262,144 characters.
Expand a multi-line change to select individual lines within the block.
If the file or source changes, reopen the preview and choose the blocks again.

You can undo or redo up to 32 retained recovery steps per file in a given conversation,
run and workspace grant. Undoing a recreation removes the file. Redo puts it
back. If the file changes again, RiA leaves it alone. If RiA cannot save the
recovery record, it rolls back the change. These actions are separate from
undoing or redoing a reply's file changes.

### Undoing a reply's file changes

Undo restores the contents replaced by a file tool or removes a file it created.
A recorded undo can be redone while its version is still available. The card offers
these actions for eligible checkpoint records:

- **Undo changes** at the top of the card opens a list of the reply's files, checked
  against the files as they are now. Every file that can be undone is ticked; untick
  the ones to keep. The button says how many files it will undo. With only one file
  to undo, it is undone at once.
- **Undo this file** in a row's ⋯ menu undoes that file and any linked moves.
- **Undo or redo selected changes** opens a preview of the reply's text
  edits to an existing file. Select changes to undo or changes to reapply,
  one direction at a time. Each preview compares the original edit with
  the current version. Overlapping or ambiguous changes are skipped.
  A later save invalidates an open preview. Reopen it to compare again.
  The selection survives a reload while the checkpoints are retained.
  Undoing every change in an otherwise unchanged file brings back the
  ordinary **Redo this file** action. Changes to other lines stay in place.
  Both snapshots must fit within 2 MiB each. Creation, deletion, moves,
  replaced files and changes attributed only to terminal commands are excluded.
- The result is a short notice with **Redo**, which takes that undo back for exactly
  those files. An undone row reads "Undone" and "Back as it was before this answer";
  its ⋯ menu then offers **Redo this file**, and the top of the card **Redo changes**
  once nothing is left to undo. The card shows how many files are undone, and keeps
  showing it after a reload.

For whole-file undo, a file that changed again since the reply (by you, another program or a later reply) is
left alone, and its row says so; so is one whose earlier content was not kept, with
the reason. Redo likewise leaves a file that changed after the undo. Before an undo
replaces or deletes a file it keeps what the file held (up to 64 MiB), which is what
redo writes back; a larger file can be undone but not redone. Undoing an answer that
ran in several requests (approvals) covers all of them. The next reply is told which
files you undid or redid, so the model reads them again rather than building on an
old view. Undo and redo are refused while the conversation is still answering.

Each file is checked again at the moment it is changed, not only when the list is
read (`src/lib/checkpoints/commit.ts`). The file is first moved aside under a
temporary name in one step, so what is checked is exactly what is replaced; a file
that is no longer as the reply (or the undo) left it is put back untouched and
reported as changed, and its records stay as they were. New content takes the name
only while nothing else holds it (a hard link, or an exclusive copy where the drive
has none), so a file created under the same name in the meantime is never written
over. RiA removes the moved-aside file once it records the change. If recording fails,
it tries to put the file back. When another program takes the old name or blocks
restoration, RiA stops rollback, keeps the copies it has already restored and marks
the affected rows as incomplete. Check both paths and any `.ria-undo-*.aside` files
in their folders before making further changes. RiA's own writes to one file take turns
(`src/lib/local-files/file-writes.ts`): an undo and an `editProjectFile` edit of the
same file never interleave, and the edit's own hash check refuses an edit planned
against content an undo replaced.

Both `editProjectFile` and `editExternalProjectFile` record which version they
replaced. Earlier contents up to 64 MiB are kept by SHA-256 in `checkpoints/blobs/`
in the cache folder (beside the database unless one was chosen). Identical content
is stored once; it is compressed when that saves space. Records in
`file_checkpoints` name the hashes, the folder and the run. Existing terminal-
snapshot checkpoints are excluded from new undos. Already completed undos remain
eligible for redo using their saved contents and the same version checks.

Checkpoints are kept for 14 days. The store holds up to 2 GiB unless changed in
**Settings → Workspace permissions → Undo storage limit** (1, 2, 5, 10 or 20 GB),
which also shows how much it holds. Past the limit, unreferenced copies go first,
followed by the oldest retained versions. Checkpoints whose required content was
removed are shown as unavailable. A lower limit is
applied at once. Content that no checkpoint needs is removed at
start-up and shortly after new checkpoints. Revoking a folder removes its
checkpoints. Deleting a conversation removes its checkpoints with it. Checkpoints
are not part of backups. The new tables (`file_checkpoints`, `checkpoint_preferences`)
are additive; older builds ignore them. The store lives beside the database, in the
data directory.

`POST /api/conversations/:id/undo` takes `{ runIds, action, files? }`. `action` is
`status` (each file's state from the records alone, without reading any file: what
the card shows), `preview` or `redo-preview` (what would happen to each file, checked
against the files now, changing nothing), `undo` or `redo`. Each returns `files[]`
with `path`, `action`, `status`, `undone`, `redoable` and, for half of a rename,
`pairedWith`. `files` (`[{ grantId, path }]`) limits any of them to those files.
`status` has its own, higher request limit, since every card reads it as it comes
into view. `GET`/`PUT /api/checkpoint-preferences` reads `{ limitMb, usedBytes,
choicesMb }` and sets `{ limitMb }`.

In the desktop app, clicking an existing file opens its default system
application. `POST /api/terminal/files/resolve` accepts the grant ID and relative
path, authenticates the caller, rechecks current terminal permission and canonical
containment, and returns an existing regular file's absolute path. The trusted
Electron bridge invokes `shell.openPath` only after the click. Deleted files are
disabled; moved files, revoked permissions and missing default applications show
an error without discarding the change record. The web runtime displays the
summary without offering native file opening.

Execution details retain the reviewed command, directory, output and result.
Historical standalone file-tool references remain readable in these details.

## Continuing work

For new delegated work, choose a brief, a summary or a filtered snapshot.
See [Choosing context](subagents.md#choosing-context) for the information
each mode shares. Context cannot extend the child's tools or workspace.

To follow up on a completed sub-agent task, pass its ID as `previousId` to
`runSubagent` and omit `context`. Find the ID in the expanded card or through `checkSubagents`.
Each follow-up gets a new ID. Continue from the latest
[completed task with a report](subagents.md#choosing-permissions).
The conversation, workspace, delegated directory, document scope and unattended
status must match. Repeat the same `directory` for a scoped task. Every call
defaults to read-only. Terminal work requires explicit `access: "inherit"`
and remains subject to the conversation's approval rule.
RiA rechecks current permissions and rebuilds up to eight turns of briefs,
reports and recent activity summaries within about 24,000 characters. Tool
payloads and approvals do not transfer. Older tasks with no recorded scope
remain available as reports only.

The main agent and each task sub-agent track progress independently. When a
sequence of one to four steps repeats three times with the same inputs and
results, RiA prompts the model to change approach. A fourth identical cycle
requests a final answer with tools disabled for that stream. An immediate
status check counts, even if the elapsed time has changed. A real command
wait, newly printed output or an answer from the user breaks the cycle.

For repeated foreground failures, RiA checks the approved script, directory,
permission revision, options, exit code and both output streams. Each retry
gets a new command ID and its own approval decision. The comparison ignores
those attempt IDs, timestamps and log expiry. The fourth-cycle limit applies
when the command ended, output is complete and a complete workspace snapshot
shows no changes. Similar failures after a parameter change, possible writes
or truncated output prompt the model to check the log and actual effects.
After approval RiA resumes progress tracking from confirmed results in the
same unfinished reply. Earlier approvals never authorize another launch.

Changing the search terms can still return the same evidence. After three
cycles of equivalent search results, errors or blocked actions, RiA suggests
checking the source, scope or prerequisites. The model keeps its tools for
further investigation. This comparison requires a matching outcome for every
call in each step. It preserves differences such as a new source, an advancing
report page or a change to a file. A new task instruction or background
report starts a fresh comparison. The reminders apply only to the current
model request.
