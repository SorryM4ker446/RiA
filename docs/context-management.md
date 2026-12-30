# Model context capacity and task compaction

RiA keeps the conversation on screen even when the model can no longer take the whole transcript in one request. It can shorten older tool results and summarize completed work. The latest question, active decisions and recent results take priority.

- Hover over the [context ring](#usage-indicator) in the chat composer to see how much room the latest input used. For the cost of all the calls behind an answer, open [Turn usage](model-usage.md#turn-usage).
- **Organizing context…** can appear at the start of an answer or between steps. RiA continues the same answer when the input is ready. You can still use **Stop**. A separate job maintaining the conversation summary can finish after you stop.
- To organize a long chat yourself, choose [**Compact context**](#compaction-tool) from the slash menu. Summaries can omit details. Restate a critical constraint or ask RiA to check the original record when exact wording matters.

Under **Settings → Models → Defaults & call settings → Context capacity and compaction**, set a context window and maximum output for each chat model or leave them blank for automatic values. A configured value cannot increase a known catalog limit. If the window is unknown, RiA uses a provisional 131,072-token ceiling. Check your provider's limit before relying on large requests.

The library saves capacity when you add a model. For OpenRouter, RiA uses a smaller top-provider window when one is listed. Refreshing the [catalog](model-catalog.md#caching-and-failure) alone can leave the capacity stored in **My models** unchanged. Older library entries remain readable. Keep a workspace backup before upgrading if you might return to a version with an older settings format.

## Prompt layout

The system prompt includes instructions, tool rules, preferences and the assistant template. Ordinary chat can include an index of enabled Skills for on-demand reading, or inline instructions when the reader is unavailable. RiA adds relevant references to the user message they belong to. These can include older excerpts, file changes and memory. A conversation summary, when available, precedes the recent exchanges and includes a task record with selected file and skill references.

The model can receive a different view of the conversation from the one you see. RiA keeps recent messages and paired tool calls and results when they fit. Older exchanges may be represented by a summary or excerpts. A model switch can change the available space, image input and compatible reasoning history. Reopening the chat still shows the saved conversation.

[Steering instructions](conversation-management.md#changing-a-task-while-it-runs) enter the model input in the order RiA applies them. Pending and expired updates do not become instructions for a later turn. When older exchanges are compacted, the task record can keep short excerpts from the first and latest covered requests and up to three recent applied updates, in order. These excerpts can be shortened or omitted when space is tight. The original messages remain available in the conversation.

When a conversation has an authorized workspace, RiA reads UTF-8 `AGENTS.md`
from its root as the answer starts, including when an approval resumes. The
instructions accompany model requests for that answer and count toward its input
budget under **AGENTS.md**. RiA checks the workspace again before
sending the instructions. Its safety rules and the user's explicit request take
precedence. The instructions cannot change directory access, approvals, or billing.

RiA reads the current file again for the next answer. A missing or empty file
adds no instructions. The normal project file-read limit applies. Within that
limit, the complete instructions use the selected model's input budget alongside
the system prompt, tools and conversation. RiA compacts eligible history to make
room. If the required context still does not fit, or the file exceeds the general
read limit, RiA pauses workspace operations and reports the reason before running
an approved action on resume. The context usage details indicate when the file
could not be read safely. A tool read of the exact version already loaded as
instructions sends a reference with the file hash and line range. Its original
result remains in the execution history. Restoring files after compaction skips
the file already supplied as current instructions, and a read of another version
still carries its contents as tool evidence.

### Prompt caching

RiA reuses the unchanged beginning of a request where possible. Chat requests to Anthropic models through OpenRouter can mark cache boundaries at the system prompt, the previous turn and the end of the request. A summary written from the existing prompt can also reuse that prefix. A summary built from separate records has a different input.

The provider decides what it can reuse. [Usage estimates](model-usage.md#usage-and-estimates) can apply configured cache rates when the provider supplies a breakdown. The call history stores the resulting cost and token totals without separate cache counts.

## Repeated reads

A file read the model already has, word for word, earlier in what it is sent is sent
again as a short note: a later `readProjectFile` result with the same folder, file
version (content hash) and lines as an earlier one still shown whole says
`unchanged`, its path, hash and line range, and the call it repeats, in place of the
text. The call keeps its result, the stored conversation and execution record keep
the whole read, and the note is the same on every step, so a provider's prompt cache
keeps matching. A read of changed content, other lines or another folder is sent
whole, and so is one whose earlier copy is no longer whole in what is sent (folded
into the summary or cut to an excerpt) (`src/lib/chat/step-context.ts`). In the same
spirit `readDocument` sends its excerpt once: `pages` says which page each part of it
comes from and the document offset where that part starts. Later reads of the same
document version, range, text and page positions use a reference to the earlier call.
Window selection and background compaction estimate the model-facing tool output,
including terminal previews and repeated-read references. Each candidate window counts
its own first complete copy before charging for references to it.
The budget follows the model-facing form, as Codex does when it limits tool output before
counting retained history. Claude Code's troubleshooting guide likewise uses bounded reads
to keep large tool results from immediately refilling a compacted window.
[Codex context history](https://github.com/openai/codex/blob/main/codex-rs/core/src/context_manager/history.rs) · [Claude Code compaction troubleshooting](https://code.claude.com/docs/en/troubleshooting#auto-compaction-stops-with-a-thrashing-error)

## Request budgets

RiA subtracts output space and a safety margin from the context window to get the input budget. The margin is 5% of the window, bounded between 32 and 32,768 tokens.
The automatic output reservation is at most 8,192 tokens and at most a quarter
of the context window. The reservation only sizes the input budget; it is not
the cap sent to the provider. Each call is capped by the known output limit — the
configured value, else the catalog value, never above the catalog — reduced only
as far as that call's estimated input requires to stay within the window, and
never below the reservation. When neither a configured nor a catalog output
limit is known, no cap is sent, for any provider and model, so the provider's
own default applies: an assumed figure would be a guess, and one above a
model's real limit makes the provider refuse the call. An internal call that
asks for a cap keeps it, within the room a known window leaves. The one
exception is a scheduled background call while a background monetary ceiling is
enabled: with no known limit, it is capped at the reservation so it can be
priced.

Counting uses a character-class estimate with request framing, covering system
instructions, tool JSON schemas, messages, summaries, retrieval evidence and
materialized attachments. Runs of lowercase letters and spaces count a token per
four characters and runs of capitals one per two; digits, punctuation and
control characters count one each. Non-ASCII characters count half a token per
UTF-8 byte, and characters outside the Basic Multilingual Plane count four. Each
run is rounded up, so mixed-case random text such as base64 is not undercounted.
Measured against the cl100k and o200k encodings, this overestimates prose, code
and JSON by roughly 1.7-2x and Chinese by roughly 1.6x; the earlier UTF-8 byte
count overestimated them 3-5x and 3x. Images (PNG, JPEG, GIF, WebP) are counted
from their dimensions: scaled to a long edge of at most 2048 pixels, as common
providers resize them, at one token per 750 pixels regardless of file compression.
If dimensions are unavailable, the estimate falls back to the decoded byte count. A 4000x3000 photo therefore counts about 4,200 tokens instead of its
millions of bytes. Other binary attachments still count one token per byte.
Adjacent OpenRouter summary fragments with the same response index count as a single
summary for planning. The original reasoning replay blocks still go to the provider.
This is a planning estimate, not a provider tokenizer or billing
count, and provider-added hidden context cannot be counted locally.

Chat and task agents reserve space for recent history at the compaction target.
If the initial tool definitions exceed the remaining space, they offer groups
of specialized tools through `findExtensionTools`, provided the catalog costs
less than the definitions it replaces. The initial estimate includes the catalog
and excludes extension schemas already deferred. Workspace reads, edits, search,
terminal control and conversation history stay available even if they exceed
this target. In small windows, tools for files outside the workspace, memory,
knowledge and web research can load on demand. Extensions marked for immediate
loading keep their full definitions.

Discovery adds a step. Each step counts the full definitions it actually offers,
including previously loaded tools. A tool selected explicitly for the first step
is counted alone. A forced final answer carries no tools. Parameter descriptions,
validation and approval checks stay intact. The plan stays stable within a turn,
including during provider fallback, and is rebuilt on the next request.

Picture IDs and source messages stay available after compaction. For uploaded and
generated pictures, a visual question can retrieve saved pixels with
`readConversationHistory` and `imageIds`. For previous local image reads, RiA can
provide recent source references within the current workspace and tool permissions,
including the path, version label and PDF page when applicable. Mentioning a name
or referring to a previous image in prose does not attach its pixels. The model
can use the indicated file tool to inspect the current file if the request calls
for it. A different source version means the file may have changed. Explicit
attachments and user-selected workspace previews still accompany the request.
The step attaches the result only when
the active model can see images, keeping each picture with its ID. Current
attachments take priority and repeated IDs share one visual payload per step.
The saved context report records the actual image count, estimated visual tokens
and Base64 size separately. [Media storage](media-storage.md)

Within a tool loop, a step is measured from provider usage when it can be: while
the prepared prefix, system instructions and tool definitions are unchanged,
its size is the positive input count the provider reported for that step plus the calibrated estimate of the messages
appended after it. Request framing is counted once. If a different model takes over,
chat and task agents discard the previous count and project the messages, images
and compatible reasoning for the receiving model. The retry keeps the tool
definitions already offered for that step. The ratio the provider reports also calibrates the remaining
estimates of the stream: the first step counted replaces the guess the stream began
with, and from there the scale only rises, so a model with a less efficient tokenizer
compacts or refuses a later step instead of overflowing. The scale, the count the
provider last reported and how it compares with the estimate are saved in the
execution details, including for turns that end in an error.

The saved context report identifies the model used for planning, how many
messages fell outside the initial history window and whether the request waited
for a summary. It also records the latest in-step fold's trigger, the input
estimates immediately before and after replacing the history, the number of
covered turns and whether the replacement used fallback excerpts. Final fitting
can still remove supplemental material. These estimates are for diagnosis.
Use the model call records to total actual usage.

RiA uses a recent measurement from the conversation when it matches the selected model. Otherwise it can use the largest ratio among that model's last 20 recorded measurements. The scale can fall below one, with a minimum of one third. The local planning cache is excluded from portable backups. When data is missing or unreadable, RiA uses the unscaled estimate.

The history is the stored conversation, not only what the browser has loaded:
turns before the browser's first message are read from storage, starting at the
last message the current summary covers. Earlier turns of the conversation may
use everything under the compaction trigger, measured in the same estimated
tokens, and travel with their real tool calls and results, so a later turn can use
what an earlier one read. Only a very long tool input, such as a whole script, is
cut to an excerpt, and a call that never finished stays as a note, since it has no
result to pair with. A model or assistant without tools gets every turn as text. Turns beyond the window are covered
by the conversation summary and labelled excerpts; the per-step check then compacts
within the request as needed. The window starts right after the last message the
current summary covers for as long as the turns after it fit. Only when they no
longer fit are older turns dropped, down to 30% of the window, and the summary
extended to the new start. Tool calls the summary stands in for are not sent and take
no room. The per-step check prefers to keep the preceding exchange and shorten
large tool results. If the full request still exceeds the input budget or the
provider reports an overflow, it can also summarize that completed exchange.
If inserting the new summary still leaves the request over budget, RiA checks
for more completed history to fold once more within the same call allowance.
The latest user message, its photos and pending approvals stay intact. The start therefore holds for many turns: the summary is
reused instead of being regenerated before every answer, and the prompt prefix
stays the same, so provider prompt caches keep matching it. When excerpts are
needed for uncovered turns, their budget grows with the window: at least 4,000
characters, otherwise an eighth of the window's estimated tokens.

The service records native reasoning with the provider, concrete model reported
in the response, and chat protocol. It replays the record when the target of
the next request matches that source, including when a fallback takes over.
Mutable routing targets omit native replay. A compatible DeepSeek Chat
Completions step receives its original `reasoning_content`. A compatible
OpenRouter step receives the original signed or encrypted
`reasoning_details` in response order, including blocks saved during automatic
continuation. If a provider reuses an earlier tool call ID, the conversation
assigns the new call a unique ID and retains it for its result and approval.
Older messages with unknown provenance retain their visible reasoning, answer,
and tool results. Only the answer and tool evidence from those messages are
available to the next model. [DeepSeek thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/) · [OpenRouter reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)

A completed answer can start a background check. Cancelled or failed answers
and answers waiting for approval skip it. Once the turns after the
current summary reach 85% of the window, or sooner if another turn the size of the
latest would not fit (never below 50%), a background job folds them down to the same
tail, so the next request usually finds it ready. When what the provider counted for
the latest request, which includes the instructions and tool definitions, plus another
such turn would come within 5% of the compaction trigger, it folds whatever the window
says. This lookahead only uses the latest answer's report when the model,
window, input budget and trigger still match. If a request
still has to fold before it can start, its response starts first and tells the reader
context is being organized, and a refusal after that arrives as a stream error. After three consecutive
failures a conversation stops trying until it has grown by ten messages, so a failing
provider or a summary that never fits does not cost a call on every turn. At most one job runs per
conversation. Concurrent manual requests recheck the boundary in sequence.
A request waiting on a background check can still summarize a missing interval
if the check found room or the completed job covered too little. Cancelling the
wait prevents that extra call. A request with an existing summary can proceed immediately if all
uncovered messages outside the window fit in full. If a first summary is needed,
or the uncovered interval would be clipped, the request waits for compaction to
read the stored history. If compaction fails, the answer gets labelled excerpts
with the missing range and instructions to verify any exact evidence it needs.
Stopping that wait closes the run, and the job carries on,
since the next request needs the same summary. A restore is refused while a job
holds a model call it will write back, and a job that exits with the process
loses nothing.

Saving a new message leaves the summary alone. Rewriting a stored message, as an
answer continuing after an approval does, advances the history revision so that
a summary still being written from the old text is refused; the stored summary
is cleared only if it does not provably end before the rewritten message.

After a fold, the restored content stays stable for the provider's prompt cache while
the workspace grant and input budget match. A budget change, workspace switch or revocation triggers a fresh restore
from the current grant. Snapshots saved under earlier restore rules are rebuilt from the
saved file and skill references. A queued or retried request checks the grant again before
submitting a prompt with restored file references. The restore lists up to five
previously read or edited paths in the current workspace, ordered by modification
time with the newest first. Each entry includes the last recorded content hash
when available. Current contents require a file read. RiA also restores the skills it used, up
to 5,000 tokens each and 25,000 in all, keeping the start of each and dropping the
oldest first. Headings, file references and truncation notices count toward
the combined 15% limit. The same token estimator checks each retained skill
prefix, including mixed-language text and emoji. When building this snapshot, RiA skips
files already visible through a successful read or write, including individual writes
in a partial batch. Later reads do not rewrite that historical snapshot. A fold during
a turn builds it immediately. Other folds build it on the next request.

For new calls, a skill read must return the requested package and, when
applicable, the requested reference file. A checklist update must return
progress matching its items. A failed, skipped or unanswered call leaves the
previous confirmed state intact. Earlier summaries can retain references
without individual call receipts. Restoring a reference still requires an
enabled skill and available space.

Each request checks the filesystem metadata of up to twenty previously seen files
without opening their contents. Changes to file identity, size or timestamps can
trigger a reminder, even if the bytes stayed the same. A missing file or an older
record with no comparable metadata is flagged separately. This hint cannot prove
content equality. File edits still check the actual content hash.
Batch edits record the resulting hash of each successful write. Failed and
unattempted entries do not establish a new version. An older successful batch
entry without a resulting hash leaves the version unknown.

Every chat model step checks its budget, including steps after terminal or other
tool results. Before a pending approval is claimed or executed, the complete
initial context is checked. The provider middleware checks every actual request
again, including summaries and attempts to use a smaller fallback model; as the
callers measure more precisely, it refuses only input that cannot fit even at the
lowest calibration, and sizes the output cap from the learned one.
A local capacity check never replays a completed tool call.

At 90% of the input budget, results of finished tool interactions are first
shortened to bounded excerpts, oldest first, until the step is back near 60%.
This takes no model call. An excerpt is a sixteenth of the input budget in characters,
between 1,600 and 24,000, so a small window keeps room to work in. A file read keeps its first and last lines and says which
lines were left out and how to read just those; other results keep both ends. Each call stays paired with its result, the newest
interaction is untouched (a turn reloaded while waiting for an approval holds all its
calls together, and then what was approved and the result read last count as newest), and a terminal result still names its full log, so the
model can read the part it needs. The same excerpts are used for the rest of the
stream, so the prompt prefix stops changing, and stored messages are unaffected.
When newly read terminal log pages would make a step exceed its input budget,
RiA first excerpts those pages while keeping their saved log references and line
numbers. This can leave room for earlier verification results in the same step.
If the step is still at 90% after that, completed older interactions are folded into
a task handoff, targeting approximately 60% usage when the retained input allows
it. While the step still fits, a fold that would free less than a fifth of the input
budget, or 32,768 tokens on a very large window, is not paid for: once results are excerpts there may be little left to free,
and the summary, which itself takes room, would cost more than it saves. The latest user request, the preceding user/assistant interaction, newest
tool interaction, and pending protocol parts are retained. RiA folds a prefix
of complete older turns toward the target, leaving later turns in their original
form when there is room. Packed tool histories can fold a prefix of completed
call/result pairs while preserving a pending approval. Calls with reused IDs
can only be removed with their complete message block.
If a step still does not fit after folding, what was put back under the summary is dropped
and then the newest tool results are shortened to excerpts too, so the model can carry
on and read less at a time. A pending approval's input is never shortened. If a turn
folds eight times within twenty steps, what a fold frees is being used up almost at
once, usually by tool output nearly the size of the window, and the turn stops with
`CONTEXT_LIMIT` rather than spending a summary every two or three steps. An input
that still cannot fit produces `CONTEXT_LIMIT`, not a generic invalid request-body
error. Initial refusals return HTTP 413; refusals during a stream
appear as a stream error and end the run with its saved partial evidence.

When the provider itself refuses a chat step because its input exceeds the
model's window, the local count was too low. The step's calibration is raised
(by at least 1.25x and at most 2x), the usage anchor is dropped, every completed
interaction is folded as above, and RiA compares both full inputs at the same
scale. It retries once if the new estimate is smaller and fits the window.
The comparison includes tools and images. A second refusal ends the attempt.
Completed tools do not run again.

RiA recognizes context length errors in HTTP 400 and 413 responses, explicit
`context_length_exceeded` codes and equivalent stream errors without an HTTP
status. RiA checks the provider's error code, type and affected parameter
before considering the wording of a refusal. An unsupported parameter or
an invalid tool definition does not trigger compaction, even if the error
quotes a context limit. Context errors skip ordinary network retries and fallback. The saved
context report records recoveries. A [task sub-agent](subagents.md#choosing-context)
can also shorten inherited context to fit its own model.

### Compaction tool

1. In the chat composer, open the slash menu and choose **Compact context**.
2. Optionally describe what to preserve, such as a scope decision, an error message or the next step.
3. Choose **Organize**. RiA reports the result or tells you there is nothing to organize. Your input and the latest exchange stay in place while it works.

This action can make [billable summary calls](model-usage.md#call-attribution-and-admission) without adding a question or answer to the transcript. It can run even when automatic compaction has paused after failures. On failure, the existing summary coverage stays in place. Check the composer for your instructions before trying again.

Open **Earlier turns were compacted** at the boundary to read the summary. The earlier messages stay readable. If RiA only shortened tool work within a turn, there may be no boundary between messages to mark. Automatic compaction and the slash command update the same conversation summary.

### Internal sub-agent model

Choose **Settings → Models → Defaults & call settings → Internal sub-agent model** for work such as summaries, planning a web search, memory and approval reviews. This choice is separate from the model that carries out a [delegated task](subagents.md#internal-sub-agents).

Without a usable internal model, RiA can use the model handling the request. A failed summary on the internal model can be tried on the main model if the request still has summary calls available. Removing the internal model from **My models** clears the selection.

### Usage indicator

Hover over or focus the ring in the chat composer. Its percentage compares the input from the latest available context report with that request's context window. RiA uses the provider's count when available and a local estimate otherwise. After manual compaction, the updated figure is an estimate until the next report.

The breakdown estimates how that space was shared by messages, tool results, summaries and restored material, system instructions, tools, skills, memory, `AGENTS.md` and references. The buffer includes room for output and safety. Free space shows how much more input fits before the compaction threshold. Older reports may have only a total. The ring is hidden without a report and in image mode.

A long answer can make several calls, each with its own input. [Turn usage](model-usage.md#turn-usage) adds those calls together, so its input total can exceed the window even when the ring shows room to spare.

## Task state and recovery

Task handoffs suit any conversation. They cover what applies of the user's goal,
preferences and constraints, confirmed decisions, completed work, unresolved errors,
and anything still running or awaiting approval. They preserve exact identifiers,
diagnostic lines and source references when needed. Routine updates can be combined
to keep room for binding constraints and pending decisions. Instructions distinguish
planned work from completed work and what was checked from what was only claimed. A
fold during a turn is told what the user asked for, since that message stays in the
conversation and so appears in no evidence; without it a summary cannot say what the
work was for.
Summaries follow the conversation language independently of the interface language.

The first normal follow-up to a conversation interrupted by a restart can
receive a bounded excerpt of saved execution evidence alongside the user
request. The excerpt covers one execution under the current workspace
authorization. If the preceding reply resumed after approval, the check for
unconfirmed operations also covers earlier executions linked to that reply.
RiA leaves the excerpt out of persisted summaries.
See [execution history and recovery](execution-history.md#chat-tool-details).

Under the summary travels an application record of the latest forty commands and file
edits. Terminal launches, checks and stops for one command share a record by command ID.
The record keeps the latest known process state, the exit code when available, the saved
log ID, and a tool call ID for looking up the original output with `readConversationHistory`.
When a check or stop returned the latest captured output, use the primary `toolCallId`
to read it. The initial reference is retained separately. For older records or earlier
chunks, search conversation history by command ID and then open the relevant tool result.
It uses the recorded final result of a background command even if the assistant never did
a final check. A launch with an unconfirmed outcome stays unknown after a service restart.
Use `readTerminalLog` for original line numbers and output while the log is available.
That lookup exposes a saved approval decision separately from the execution state.
A conversation has one summary, however it was written. A fold during a tool loop
goes straight into it, with the tool calls it stands in for, so the next request, or
this turn resuming after an approval, neither resends that work nor summarizes it
again. If the fold had to fall back to labelled excerpts, those stand in for this
turn only and shrink to fit around the request and retained records. A provider that reuses a call identity
within the conversation keeps that call in the prompt. Full response
messages and tool records are still persisted. Between requests, the existing chat
summary fields retain task state together with the covered message and history
revision. Only new evidence is folded into a current task-state summary. When a
browser page omits intervening messages, those messages are read from storage.
Older summary formats remain readable; extending their coverage carries their
valid state forward while rebuilding from stored evidence. Concurrent history
edits or newer summary coverage prevent an obsolete write from winning.

Older-turn compaction reads the saved messages from the previous coverage boundary
through the proposed new boundary. The new boundary is written only after the
summary succeeds and the stored history revision still matches. A fold during a
turn can reuse the chat model's cached prefix when there is no uncovered interval,
with the full results of anything shown as excerpts added to the writing request.
It uses records when the prefix cannot be reused, including when an internal
sub-agent model writes the summary.

Older-turn summaries receive every stored tool call of each message, each in the
same bounded record form the in-stream compactor uses, which keeps status, exit
code, errors, diagnostics and file changes ahead of long output. A record is up to
an eighth of the input budget in characters, between 6,000 and 24,000, so a summary
on a large model sees much more of each result, and a fold reads the results
themselves even when the model was only shown excerpts of them. Summaries reason the
way the conversation is set to: thinking turned off stays off for them too. Summarizer
requests go in one call whenever the model can hold the evidence, and are otherwise
batched. For summary planning RiA reserves a sixteenth of the window, normally
2,048 to 16,384 tokens, capped at the model's known output limit. Only the
amount above the usual output reservation needs extra room. The writing
instructions aim for three quarters of that space. Regular calls follow the
chat output rule and keep the saved summary within a separate size limit.
The deadline is one minute per 2,048 reserved tokens, rounded up to a whole
minute. **Compaction calls per request** in model call limits defaults to 20.
Older-turn summaries, in-stream compaction and
[sub-agent handoffs](subagents.md#choosing-context) share this allowance.
Once used up, ordinary compaction continues with labelled
excerpts and its execution details show that the limit was reached. If an
older-turn summary ran out of calls after completing some batches, the waiting
request can also use that bounded draft as incomplete historical evidence. The draft
can include bounded historical file references from the active workspace.
Plain text in the request never selects files for automatic rereading. This material is request-local,
leaves the saved coverage boundary in place and
yields to required context when space is tight.
Each model submission checks the active grant for the restored file references.
After a workspace change, rebuilding the prompt keeps the draft and drops those references.
When a regular chat send switches to a smaller context window, the previous
answer's actual model can write the older-turn handoff if the new model would
likely need more than the remaining calls. The previous model must be available
through the same provider, have known input and output token rates no higher
than the new model's, and fit the evidence in one call. A configured internal
sub-agent model keeps precedence. The attempt counts against the same allowance
and limits the output to the new model's handoff size. If the previous model
requires thinking or the adapter explicitly enables it for the request,
compaction uses the regular path. Thinking shares the output cap with the
handoff and the effort setting gives no portable bound for that share.
The attempt requires at least two calls remaining, leaving the receiving model
a call to write a draft if it fails. Older messages without an actual model
record use the regular path.
Summary calls use the `summary` source in [usage records](model-usage.md#call-attribution-and-admission) and share the concurrency limit. Compaction needed to answer an automatic task and the initial handoff to a child use the task's spending allowance. Independent maintenance after a turn and manual compaction have their own lifetime and do not use that allowance.

If summarizing fails, times out or produces incomplete output, RiA can use labelled excerpts. The original records stay intact. Ask RiA to check a specific earlier statement or tool result. When tools are available, the model can search this conversation with `readConversationHistory` and read a matching message or tool result in pages of up to 20,000 characters. This tool is not available in the composer.

Execution details can show the compaction count and whether RiA used excerpts, including after a reload. Stopping an answer cancels its remaining steps. Independent summary maintenance can finish for a later turn. Completed filesystem changes remain. If the answer exhausts its output allowance and cannot continue, RiA marks the execution failed with `output-limit`.

## Remaining limits

- A generated summary can omit details. Use the original message or tool result
  to verify an exact quote, constraint or operation.
- Different providers accept different forms of tool and reasoning history.
  Only compatible records can be replayed in their native form.
- If tool definitions and one tool result take up most of the window, the
  model may need to read smaller sections of a file or request more excerpts.
  Repeated compaction can stop the task. Ask for narrower reads or switch to
  a model with a larger window.
- Chat and task agents warn after three identical tool cycles and request a
  final reply without tools after four. A bounded terminal wait that expires
  while work continues or an actual user answer breaks the cycle. Immediate
  polling, elapsed time alone and unchanged log pages still count. This guard
  does not set an aggregate time, cost, failure or step ceiling.
- Terminal output beyond the capture is recoverable only while its log exists:
  logs expire after seven days, are bounded in size and are removed with the
  folder's permission. See [terminal tools](terminal-tools.md).
- Estimates are calibrated from provider-reported usage, which providers may omit;
  without it the first step relies on the character-class estimate alone.
- Summary and tool synthesis requests can fail if the provider refuses the input.
  An unrecognized provider error may be reported as an ordinary request failure.
- The latest mandatory input, active reasoning or approved command may exceed a
  small model's budget. Such requests are refused without shortening the command.
- A process or service restart interrupts active work; it does not automatically
  resume a terminal command or replay a write. The follow-up can use saved
  messages and recorded execution evidence with current permissions and
  applicable approvals.

Automated code-task coverage runs a temporary multi-file Node project through a
real terminal: inspect, failing tests, code modification, passing tests, older
results shortened to excerpts and a reloaded follow-up; a separate test covers folds
running out of their call allowance. Model decisions and summaries in these tests
are deterministic fixtures; these checks validate execution and context contracts,
not the problem-solving quality of a real remote model.
