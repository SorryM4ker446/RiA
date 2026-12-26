# Model context capacity and task compaction

The model library retains each provider's reported context window and maximum
output size. OpenRouter's top-provider context is respected when it is smaller
than the model-wide window; DeepSeek supplies `context_window` and
`max_output_tokens`. Refresh the catalog and re-add an existing model to update
its saved capability metadata. Old catalog and library entries remain readable.
Saving the new settings or model metadata adds fields that older builds with
strict preference schemas may reject. Keep an upgrade-time workspace backup if
you need to downgrade; no SQL migration is required by this feature.

In **Models → Defaults and call settings → Context capacity and compaction**,
each chat model can have a context window and output limit. Empty fields use
automatic values. Configured limits cannot increase a known catalog limit.
When capacity is unknown, the application uses a labelled 131,072-token planning
ceiling; this does not establish the provider's actual capacity. Configure it
from provider documentation before relying on large requests.

## Prompt layout

The base system prompt holds the assistant's instructions, tool rules, capability
status, user preferences, assistant template and skill index. This turn's
reference data — excerpts of any older turns no summary covers, which files changed,
and MEMORY.md when this copy has not been sent yet — is sent as one labelled
context block at the start of the user message it belongs to. The conversation's summary, when there is one, opens
the messages as a labelled user message, with an exact record of what was done and
the files and skills put back underneath. Earlier turns follow exactly as they were
sent: each with the context block and directive it went out with, step by step, with
its real tool calls and results, so a provider's prompt cache matches everything up to
the new message. The block is saved with its message for this, unless it is over
64,000 characters, in which case it is sent once. An approval resuming continues the
same request and sends the block it already had. A file not read back the same way, or
a turn saved before steps were recorded, simply misses the cache once.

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

OpenAI, DeepSeek and Gemini models cache a repeated prompt prefix on their own.
Anthropic models only reuse a prefix up to an explicit breakpoint, so chat
requests to an `anthropic/` model through OpenRouter mark three: the end of the
system prompt, the end of the previous turn and the end of the request, which
the next step of a tool loop extends. Generated one-off calls such as summaries
are not marked, since a cache write costs more than ordinary input and they
would not read it back. Usage records do not store cache read or write counts;
the cost a provider reports already reflects its cache discount.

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

Input budget is context capacity minus output reservation and a safety margin of
5% of the window, at most 32,768 tokens.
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
and excludes extension schemas already deferred. Routine file editing, search,
terminal control and history stay available even if they exceed this target.

Discovery adds a step. Each step counts the full definitions it actually offers,
including previously loaded tools. A tool selected explicitly for the first step
is counted alone. A forced final answer carries no tools. Parameter descriptions,
validation and approval checks stay intact. The plan stays stable within a turn,
including during provider fallback, and is rebuilt on the next request.

Picture IDs and source messages stay available after compaction. Earlier pictures
generally travel as references. A visual question can read their saved pixels with
`readConversationHistory` and `imageIds`. The step attaches the result only when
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

A conversation is scaled by its own latest request, since what it is written in
matters most: DeepSeek counts about 0.62 of the estimate on English with tools and
0.41 on Chinese. A conversation with no such request yet, or last answered
by another model, goes by what the model has seen: each turn records its largest
provider-to-estimate ratio, and the largest of the model's last 20 scales the first
step, the history window and summary batching. The scale can fall below one, since
the local count deliberately overestimates, but never below a third; without recorded
ratios the estimate is used unscaled. A conversation that turns heavier than its last
request is caught by the provider's count on the next step, and an underestimate the
provider refuses is recovered from as below.
This per-model calibration is a planning cache in its own table: it is not backed
up, and missing or unreadable data falls back to the uncalibrated estimate.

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
submitting a prompt with restored file content. The restore includes up to five
files previously read or edited in the conversation's current folder, ordered by
modification time with the newest first.
A file over 5,000 tokens is given as a path to read again. It also restores the skills it used, up
to 5,000 tokens each and 25,000 in all, keeping the start of each and dropping the
oldest first. Headings, file references and truncation notices count toward
the combined 15% limit. The same token estimator checks each retained skill
prefix, including mixed-language text and emoji. On a small
window files go back as paths. A file still in the conversation is not repeated. A fold
during a turn puts them back straight away, within the same limits; any other fold does
so at the next request.

Each request checks up to twenty files the model has seen against the hash it last saw,
and the context block names any that something else changed or removed, so it reads
them again before relying on them. Only the tool's own edits and reads update that hash.
Batch edits record the resulting hash of each successful write. Failed and
unattempted entries do not establish a new version. An older successful batch
entry without a resulting hash leaves the version unknown.

Every chat model step checks its budget, including steps after terminal or other
tool results. Before a pending approval is claimed or executed, the complete
initial context is checked. The provider middleware checks every actual request
again, including summaries and attempts to use a smaller fallback model; as the
callers measure more precisely, it refuses only input that cannot fit even at the
lowest calibration, and sizes the output cap from the learned one.
Capacity refusals do not automatically retry or replay tool calls.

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
interaction is folded as above, and the step is sent once more. A second refusal
of the same step, or an input that still cannot fit, ends the run as before.
Recognised refusals are a 400 or 413 whose wording names the context length or
window, or an OpenAI-style `context_length_exceeded` code; the DeepSeek adapter
classifies its own refusal body and keeps only that flag, never the text. The
execution details count these recoveries.

### Compaction tool

`compactContext` is registered with the other tools and is never in the tool set
sent to the model: when to compact is decided from usage, and a model could not call
anything once a request is already over the limit. The application runs the fold
automatically as described above, and a person runs it by choosing **压缩上下文** in
the slash menu, optionally typing what to keep, and sending. All of them write the
conversation's one summary.

A person's request needs no model to answer and adds no message: it folds the
stored conversation up to the latest exchange and reports the result as a toast, or
says there is nothing to organize yet. It tries even when automatic folding has
paused after failures. A failure is reported and puts the choice back. The next
request's window starts after the new summary, and the usage indicator reflects the
freed space straight away.

Where the summary ends, the transcript shows a marker that opens to what it says. The
turns above it stay readable; the model now sees them as the summary.

### Internal sub-agent model

**Models → Defaults and call settings → Internal sub-agent model** picks a chat model for
work around a turn: summaries, in-stream folds and planning a web search (see
[sub-agents](subagents.md)). Unset,
the model the work is for does it. A chosen model that was removed or whose
provider has no key falls back the same way, a summary it fails to write is tried
once on the model the work is for, and removing a model from the library clears the
choice.

### Usage indicator

Beside **Automatic tools** in the composer, a small ring and percentage show how much of
the model's window the conversation's latest request used, from what the provider
counted when it said, otherwise the estimate saved in the execution details. It stays muted until usage nears the compaction trigger.
Hovering shows what the window holds: a bar, and a row with the share of the window
each for messages, tool results, the summary and what was restored, the system prompt,
built-in tools, extension tools, skills, memory and references, then the buffer kept for
compaction and the free space; pointing at a row also shows its tokens. A part the request did not use is left out. The parts are
local estimates whose proportions divide up the total, so they add up to it. Requests
saved before this show the total only. Conversations without saved details, and image or video modes, show
nothing.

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
request. It is scoped to the preceding interrupted run and the current
workspace authorization. The excerpt is omitted from persisted summaries.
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
turn only and shrink to fit around the request and retained records. When a request
names a file that was read again after an incomplete summary, its current contents
take priority over the historical draft. A provider that reuses a call identity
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
batched. Summary room follows the model's window: the requested handoff length is a
sixteenth of the context window,
between 2,048 and 16,384 tokens and never above the model's output limit. Regular
summary calls enforce a stored state budget and follow the chat output rule above.
Each call may use the input budget less that length. The timeout is
60 seconds per 2,048 output tokens. A request may make at most **Compaction calls per request**
summary calls (default 20, in model call limits), shared by older-turn summaries,
in-stream compaction and [sub-agent handoffs](subagents.md#choosing-context).
Once used up, ordinary compaction continues with labelled
excerpts and its execution details show that the limit was reached. If an
older-turn summary ran out of calls after completing some batches, the waiting
request can also use that bounded draft as incomplete historical evidence. The draft
can include the current contents of explicitly named files from earlier reads in the
active workspace, under a separate restore budget. This material is request-local,
leaves the saved coverage boundary in place and
yields to required context when space is tight.
Each model submission checks the active grant for the restored file contents.
After a workspace change, rebuilding the prompt keeps the draft and drops those contents.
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
Summary calls count as `summary` in usage and share the concurrency limit.
Calls within a request stop with it. Ordinary history and task compaction do
not consume the daily background allowance or background cost ceilings.
When an automatic task delegates work, generating the child's initial handoff
also counts against that task's spending limits. Failure, timeout or incomplete output can leave
explicitly incomplete excerpts in place. Original records remain intact, and the model can look them
up: `readConversationHistory` finds text in this conversation's saved messages and tool
results and reads one by the `toolCallId` or message id it was shown, a page of 20,000
characters at a time. It is the model's alone: a person cannot run it or choose it,
and no template lists it, though a template allows it whenever it allows any tool. It
reaches nothing outside the conversation. Tool execution details record compaction counts and indicate excerpt fallback after
reload. Cancellation prevents the next model request and summary write; already
completed filesystem side effects are not rolled back. Output token exhaustion
marks an execution failed with `output-limit` rather than declaring it complete.

## Remaining limits

- Summary text is model-generated and lossy; correct token budgeting cannot
  guarantee coding quality or prevent every forgotten detail.
- Sending real tool records across turns has been run against DeepSeek directly and
  through OpenRouter, not yet against Anthropic with thinking on. Providers differ in
  what they accept in tool history.
- The usage indicator's figure after a manual fold is an estimate until the next
  request.
- A window not much larger than the tool definitions plus the output a tool returns,
  such as 18,000 tokens for a task reading files of 4,000, keeps only excerpts of what
  was read, so a model that needs the middle of a file reads it again. The task can
  still finish, at the cost of those reads, or be stopped by the limit on folds.
- A summary holding only tool work folded during a turn ends at no message, so the
  transcript shows no marker for it.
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
- Recovery from a provider's window refusal covers chat steps. Summary, tool
  synthesis and continuation requests report such a refusal as a failure, and a
  provider whose refusal wording is not recognised is treated as any other 400.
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
