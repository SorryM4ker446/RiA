# Model context capacity and task compaction

RiA keeps the conversation on screen even when the model can no longer take the whole transcript in one request. It can shorten older tool results and summarize completed work. The latest question, active decisions and recent results take priority.

- Hover over the [context ring](#usage-indicator) in the chat composer to see how much room the latest input used. For the cost of all the calls behind an answer, open [Turn usage](model-usage.md#turn-usage).
- **Organizing context…** can appear at the start of an answer or between steps. RiA continues the same answer when the input is ready. You can still use **Stop**. A separate job maintaining the conversation summary can finish after you stop.
- To organize a long chat yourself, choose [**Compact context**](#compaction-tool) from the slash menu. Summaries can omit details. Restate a critical constraint or ask RiA to check the original record when exact wording matters.

Under **Settings → Models → Defaults & call settings → Context capacity and compaction**, set a context window and maximum output for each chat model or leave them blank for automatic values. A configured value cannot increase a known catalog limit. If the window is unknown, RiA uses a provisional 131,072-token ceiling. Check your provider's limit before relying on large requests.

The library saves capacity when you add a model. For OpenRouter, RiA uses a smaller top-provider window when one is listed. A successful [chat catalog refresh](model-catalog.md#caching-and-failure) updates the [saved limits](../src/lib/models/preferences.ts) in **My models** where the provider supplies new values. Missing values leave the corresponding limits unchanged. Older library entries remain readable. Keep a workspace backup before upgrading if you might return to a version with an older settings format.

## Prompt layout

The system prompt includes instructions, tool rules, preferences and the assistant template. In ordinary chat, models with tools receive a size-limited index of enabled skills and can read instructions on demand. For models without tools, RiA adds instructions only for skills you select for the current message. RiA attaches older excerpts, file changes and memory to the messages they belong to. A conversation summary, when available, precedes recent exchanges and includes a task record with selected file references.

The model can receive a different view of the conversation from the one you see. RiA keeps recent messages and paired tool calls and results when they fit. Older exchanges may be represented by a summary or excerpts. A model switch can change the available space, image input and compatible reasoning history. Reopening the chat still shows the saved conversation.

[Steering instructions](conversation-management.md#changing-a-task-while-it-runs) enter the model input in the order RiA applies them. Pending and expired updates do not become instructions for a later turn. When older exchanges are compacted, the task record can keep short excerpts from the first and latest covered requests and up to three recent applied updates, in order. These excerpts can be shortened or omitted when space is tight. The original messages remain available in the conversation.

For a normal turn with an authorized workspace, RiA [reads the root `AGENTS.md`](../src/lib/local-files/project-instructions.ts)
as UTF-8 when the answer starts, including when an approval resumes. The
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

Nested instructions follow the [project file tools](terminal-tools.md#project-file-tools).
Nested `AGENTS.md` files share a separate 64 KiB limit along the path to the target directory.
A chat-only turn skips workspace instructions and tools.

### Prompt caching

RiA reuses the unchanged beginning of a request where possible. Chat requests to Anthropic models through OpenRouter can mark cache boundaries at the system prompt, the previous turn and the end of the request. A summary written from the existing prompt can also reuse that prefix. A summary built from separate records has a different input.

The provider decides what it can reuse. [Usage estimates](model-usage.md#usage-and-estimates) can apply configured cache rates when the provider supplies a breakdown. The call history stores the resulting cost and token totals without separate cache counts.

## Repeated reads

When a complete `readProjectFile` result is still in the prompt, a later read of
the same folder, file version, lines and columns can use a [reference](../src/lib/chat/tool-read-evidence.ts).
It marks the read as `unchanged`, identifies the earlier call and gives the path, content hash and range.
The saved result stays intact. If the earlier copy was summarized or shortened,
the next read must supply the text again. A `readDocument` reference also requires
matching text and page positions, including the offset of each excerpt.
For a [sub-agent report](subagents.md#reading-a-long-report), the request and
result must both match. Different search terms can return identical excerpts.
Window selection and background compaction estimate the model-facing tool output,
including terminal previews and repeated-read references. Each candidate window counts
its own first complete copy before charging for references to it.
The budget follows the model-facing form, as Codex does when it limits tool output before
counting retained history. Claude Code's troubleshooting guide likewise uses bounded reads
to keep large tool results from immediately refilling a compacted window.
[Codex context history](https://github.com/openai/codex/blob/main/codex-rs/core/src/context_manager/history.rs) · [Claude Code compaction troubleshooting](https://code.claude.com/docs/en/troubleshooting#auto-compaction-stops-with-a-thrashing-error)

## Request budgets

RiA subtracts output space and a safety margin from the context window to get the [input budget](../src/lib/models/context-budget.ts). The margin is 5% of the window, bounded between 32 and 32,768 tokens.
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

Picture IDs and source messages stay available after compaction. The model
can request saved uploads and generated pictures through
`readConversationHistory` with `imageIds`. For earlier local reads, RiA can
provide references such as a path, version label and PDF page within the
current permissions. A reference carries no pixels. The model can use the
indicated file tool to inspect the current version.

[Step preparation](../src/lib/chat/step-images.ts) checks the active model's
support for pictures in user messages and in tool results separately.
Current attachments take priority. Workspace previews selected by the user
can include pictures when access and the remaining media budget permit.
A model that accepts these previews may still receive only a receipt from
a file or history tool. Tool images must also be available to the conversation
or pass the local file's access and version checks. Repeated media IDs share
one visual payload per step. The context report records the image count,
estimated visual tokens and Base64 size. See [media limits](media-storage.md#limits-and-checks).

While the prepared prefix, system instructions and tool definitions stay
unchanged, RiA can use a step's reported input count as a baseline. It adds
the calibrated estimate for messages appended since that step and counts
request framing once. When the model changes, chat and task agents drop the
baseline and project messages, images and compatible reasoning for the new
model. The retry keeps the tool definitions already offered for that step.

The first valid count calibrates subsequent estimates for that model.
Later counts can raise the scale. If a step finishes without a positive
input count, RiA keeps the calibration but clears `measuredInputTokens`
and `observedRatio` from the report. [Persistence](../src/lib/chat/persistence.ts)
can save the report with a partial reply after an error. An error before
any reply content or a failed regeneration can leave no new report.

The saved context report identifies the model for the latest step, how many
messages fell outside the initial history window and whether the request waited
for a summary. It also records the latest in-step fold's trigger, the input
estimates immediately before and after replacing the history, the number of
covered turns and whether the replacement used fallback excerpts. Final fitting
can still remove supplemental material. These estimates are for diagnosis.
Use the model call records to total actual usage.

[Conversation calibration](../src/lib/chat/context-calibration.ts) uses the latest assistant message's observed ratio only when its [report](../src/lib/chat/context-report.ts) matches the selected provider and model. It does not search older turns for a match. Otherwise the [model cache](../src/lib/models/context-calibration.ts) uses the largest of up to 20 recent samples, or the unscaled estimate if no usable samples are available. Each sample represents the largest ratio observed for the final target during a turn. The scale can fall as low as one third. Portable backups exclude this cache.

### History and reasoning replay

For the chat window's [stored-history requests](local-api.md#conversation-and-message-pagination),
[`prepareModelContext`](../src/lib/chat/model-context.ts) reads the current branch
from storage, including messages outside the loaded page. A continuation merges
submitted approval decisions into the saved reply. Regeneration rebuilds the
history through the original question and leaves out the summary, which may
contain later answers. Integrations can also submit explicit history.

[`buildChatContext`](../src/lib/chat/context.ts) selects recent exchanges after
the summary boundary. With tools enabled, finished calls travel with their
results. Long inputs can be excerpted. Unfinished calls become notes, except
for the active approval. Without tools, earlier tool activity travels as text.
The history budget is the compaction trigger divided by the calibration scale.
When the history exceeds its allowance, RiA targets a tail of 30% of the
calibrated history budget, preserving the latest request. This is separate
from the [60% target for a full model step](#fitting-a-model-step).
Summaries and labelled excerpts cover older messages. Calls already covered
by the summary can be omitted. The per-step check prefers to keep the preceding exchange and shorten
large tool results. If the full request still exceeds the input budget or the
provider reports an overflow, it can also summarize that completed exchange.
If inserting the new summary still leaves the request over budget, RiA checks
for more completed history to fold once more within the same call allowance.
The latest user message, supported attachments and pending approvals stay intact.
RiA can reuse the same summary boundary across many turns, keeping the prefix
stable for prompt caching. Excerpts for uncovered turns share a character limit
of one eighth of the history budget in tokens, with a minimum of 4,000 characters.

[Saved steps](../src/lib/ai/message-steps.ts) can preserve the order of interleaved
text, reasoning and tool calls. Only a matching stored reply can supply native
replay data. The [display API](../src/lib/conversations/message-view.ts) exchanges
visible step fields with the window. On a stop, failure or incomplete reply,
[`stepsOfMessage`](../src/lib/ai/ui-message.ts) drops the last step's native
metadata while retaining partial text and earlier completed steps.

Before sizing the request, RiA [filters private history](../src/lib/models/replay-credentials.ts)
against each originating connection's current credentials. This prevents unusable
items from displacing useful history. Each [model attempt](../src/lib/models/observe-language.ts)
then [checks compatibility](../src/lib/models/reasoning-replay.ts) with its own
provider, protocol, model and credential, including on fallback. A key change
leaves ordinary answer text and tool results available. Older private records
without a verifiable connection are excluded. Legacy public text phases can
still accompany compatible text.

- [DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode/) can receive its original `reasoning_content`. [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) can receive signed or encrypted `reasoning_details` in response order, including across automatic continuations. Mutable OpenRouter targets omit native replay.
- Direct OpenAI Responses can carry encrypted reasoning and separate `commentary` and `final_answer` text phases, even without a tool call. A reasoning summary needs ciphertext for the same response and item. A dated model snapshot can also match its originally requested undated ID.
- Direct Anthropic signed thinking stays in memory for matching tool steps within the same request. See [direct connections](model-usage.md#direct-connections) for the conditions.

If a provider reuses a tool call ID, RiA assigns the new call a unique ID and uses it for the result and approval.

### Background compaction

A completed chat answer can start a [background check](../src/lib/chat/compaction.ts).
Cancelled or failed answers and answers waiting for approval skip it. The check
normally starts folding at 85% of the history budget, or as early as 50% if
another turn the size of the latest would not fit. A second check includes
instructions and tool definitions. It uses the latest answer's measured or estimated
input only if the model, window, input budget and trigger still match.
If that input plus another similar turn would reach 95% of the compaction
trigger, RiA can fold earlier.

When a request must wait for a fold, the response stream opens first and reports
that RiA is organizing context. A subsequent refusal arrives as a stream error.
After three consecutive failures, automatic older-turn compaction pauses for that
conversation. Ten more messages, a successful manual fold or a service restart
clear the pause. At most one older-turn summary job runs per
conversation. Concurrent manual requests recheck the boundary in sequence.
A request waiting on a background check can still summarize a missing interval
if the check found room or the completed job covered too little. Cancelling the
wait prevents that extra call. A request with an existing summary can proceed
immediately if all uncovered messages outside the window fit in full. If a
first summary is needed or the uncovered interval would be clipped, the
request waits for compaction to
read the stored history. If compaction fails, the answer gets labelled excerpts
with the missing range and instructions to verify any exact evidence it needs.
Stopping the wait closes the run. A summary job already in progress can finish
for the next request. RiA refuses a workspace restore during the summary call
and write. If the service exits before the write commits, the next request
can use the last saved summary and messages to try again.

Appending a message preserves coverage. [Rewriting a saved reply](conversation-management.md#summary-invalidation)
advances the history revision and rejects a summary still being written from the old text.

### Restoring file references

After a fold, the [restored content](../src/lib/chat/compaction-restore.ts) stays stable for the provider's prompt cache while
the workspace grant and input budget match. A budget change, workspace switch or revocation triggers a fresh restore
from the current grant. Snapshots saved under earlier restore rules are rebuilt from the
saved file references. A queued or retried request checks the grant again before
submitting a prompt with restored file references. The restore lists up to five
previously read or edited paths in the current workspace, ordered by modification
time with the newest first. Each entry includes the last recorded content hash
when available. Current contents require a file read. The references and their
heading share a limit of 15% of the input budget. When building this snapshot, RiA skips
files already visible through a successful read or write, including individual writes
in a partial batch. Later reads do not rewrite that historical snapshot. A fold during
a turn builds it immediately. Other folds build it on the next request.

RiA drops inline skill instructions from earlier request context and rebuilds
older snapshots that could contain them. User messages, tool selections and
historical tool results remain intact. A model with tools can read an enabled
skill again when it needs the instructions. A model without tools receives
only the skills selected for the current message.

A checklist update must return progress matching its items. A failed,
skipped or unanswered call leaves the previous confirmed state intact.

Each request checks the filesystem metadata of up to twenty previously seen files
without opening their contents. Changes to file identity, size or timestamps can
trigger a reminder, even if the bytes stayed the same. A missing file or an older
record with no comparable metadata is flagged separately. This hint cannot prove
content equality. File edits still check the actual content hash.
Batch edits record the resulting hash of each successful write. Failed and
unattempted entries do not establish a new version. An older successful batch
entry without a resulting hash leaves the version unknown.

### Fitting a model step

[Step context](../src/lib/chat/step-context.ts) checks every chat model step, including steps after terminal or other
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
If a newly read log page now fits, RiA can defer folding until another step.
Otherwise, once the step reaches 90%, RiA folds completed older interactions
into a task handoff, targeting about 60% usage when the retained input allows.
During normal step preparation, if the input still fits, RiA skips a summary
that would free less than 20% of the input budget or 32,768 tokens, whichever
is smaller. The summary itself takes space.

RiA keeps the latest user request, the newest tool interaction and pending
protocol parts. The preceding exchange also stays intact while the step fits
and the provider has not rejected it. RiA folds a prefix of complete older
turns toward the target. Packed tool histories can fold older completed
call/result pairs while preserving a pending approval. Calls with reused IDs
can only be removed with their complete message block.

If the step still exceeds its budget, RiA can drop restored references
and shorten even the newest tool results to excerpts. Pending approval
inputs stay intact. Eight folds within twenty steps indicate that new
content is consuming the space almost as fast as RiA frees it. RiA stops
the turn with `CONTEXT_LIMIT` to avoid repeated summary calls.

An input that still cannot fit also produces `CONTEXT_LIMIT`. Before the
stream opens, RiA returns HTTP 413. After it opens, the error arrives in
the stream and the run ends with any saved partial evidence.

When the provider rejects an oversized input **before generation starts**,
the [Runtime](../src/lib/agent/model-runtime.ts) checks permission before
refitting and again before resubmitting. [Step context](../src/lib/chat/step-context.ts)
raises the calibration by a factor of 1.25 to 2, drops the usage baseline
and folds all eligible completed history. This can include the preceding
exchange. The latest request, newest tool interaction and pending approvals
still have the protections above. RiA compares both full inputs, including
tools and images, at the same scale. It retries once only if the new estimate
is smaller and fits the window. A second refusal ends the attempt.
Refitting reuses completed tool results. A [late context error](../src/lib/models/context-overflow.ts)
after any output, including hidden reasoning or a tool fragment, ends the
attempt without a resend. Visible text may already be in the reply.

RiA recognizes context length errors in HTTP 400 and 413 responses, explicit
`context_length_exceeded` codes and equivalent stream errors without an HTTP
status. RiA checks the provider's error code, type and affected parameter
before considering the wording of a refusal. An unsupported parameter or
an invalid tool definition does not trigger compaction, even if the error
quotes a context limit. Context errors skip ordinary network retries and
fallback. RiA increments `overflowRecoveries` when refitting starts,
even if no smaller prompt fits. Check the [model call records](model-usage.md#turn-usage)
to see whether RiA admitted another attempt. A [task sub-agent](subagents.md#choosing-context)
can also shorten inherited context to fit its own model.

### Compaction tool

1. In the chat composer, open the slash menu and choose **Compact context**.
2. Optionally describe what to preserve, such as a scope decision, an error message or the next step.
3. Choose **Organize**. RiA reports the result or tells you there is nothing to organize. Your input and the latest exchange stay in place while it works.

This action can make [billable summary calls](model-usage.md#call-attribution-and-admission) without adding a question or answer to the transcript. It can run even when automatic compaction has paused after failures. On failure, the existing summary coverage stays in place. Check the composer for your instructions before trying again.

Open **Earlier turns were compacted** at the boundary to read the summary. The earlier messages stay readable. If RiA only shortened tool work within a turn, there may be no boundary between messages to mark. Automatic compaction and the slash command update the same conversation summary.

### Internal sub-agent model

Choose **Settings → Models → Defaults & call settings → Internal sub-agent model** for work such as summaries, memory and approval reviews. This choice is separate from the model that carries out a [delegated task](subagents.md#internal-sub-agents).

With no internal model selected, the request's model normally handles summaries. Removing the internal model from **My models** clears the selection. For eligible failures, the [internal runner](../src/lib/agents/internal.ts) can try the main model if summary calls remain. A [key or model refusal](model-usage.md#after-changing-an-api-key) stops automatic switching. Manual compaction reports the access problem. An automatic request waiting on the same job can use labelled excerpts if its own model remains available.

### Usage indicator

Hover over or focus the ring in the chat composer. Its percentage compares the input from the latest available context report with that request's context window. RiA uses the provider's count when available and a local estimate otherwise. After manual compaction, the updated figure is an estimate until the next report.

The breakdown estimates how that space was shared by messages, tool results, summaries and restored material, system instructions, tools, skills, memory, `AGENTS.md` and references. The buffer includes room for output and safety. Free space shows how much more input fits before the compaction threshold. Older reports may have only a total. The ring is hidden without a report and in image mode.

A long answer can make several calls, each with its own input. [Turn usage](model-usage.md#turn-usage) adds those calls together, so its input total can exceed the window even when the ring shows room to spare.

## Task state and recovery

The [summary instructions](../src/lib/chat/task-summary.ts) ask the writer to
use the conversation language and retain the user's goal, constraints, decisions,
completed work, unresolved errors and pending actions. The writer should keep
exact identifiers, diagnostics and references where needed, distinguishing
plans from results and claims from verified facts. During a turn, the writer
also receives the current request and applied updates so it can interpret
completed work even though the request itself stays in the prompt.

The first normal follow-up to a conversation interrupted by a restart can
receive a bounded excerpt of saved execution evidence alongside the user
request. The excerpt covers one execution under the current workspace
authorization. If the preceding reply resumed after approval, the check for
unconfirmed operations also covers earlier executions linked to that reply.
RiA leaves the excerpt out of persisted summaries.
See [execution history and recovery](execution-history.md#resuming-after-a-restart).

Alongside the generated summary, RiA keeps a [structured record](../src/lib/chat/compaction-state.ts)
of up to forty recent commands and file changes. Terminal launches, checks and stops for one command share a record by command ID.
The record keeps the latest known process state, the exit code when available, the saved
log ID, and a tool call ID for looking up the original output with `readConversationHistory`.
When a check or stop returned the latest captured output, use the primary `toolCallId`
to read it. The initial reference is retained separately. For older records or earlier
chunks, search conversation history by command ID and then open the relevant tool result.
It uses the recorded final result of a background command even if the assistant never did
a final check. A launch with an unconfirmed outcome stays unknown after a service restart.
Use `readTerminalLog` for original line numbers and output while the log is available.
[`readConversationHistory`](../src/lib/chat/history-lookup.ts) distinguishes the saved approval decision from the execution state.

### Saving a summary

Both paths update [one summary per conversation](../src/lib/chat/summary.ts).

- `attemptOlderTurnSummary` reads the saved interval from the previous boundary through the proposed new one, including messages outside the loaded page. It checks the history revision and previous summary and boundary again at write time. It can extend a current summary with new evidence. Older formats remain readable and can be rebuilt from saved records.
- `commitTurnFold` can record completed tool work before a whole message is covered. It checks the revision and expected summary. Moving the boundary requires a continuous interval of saved messages. Covered call IDs keep completed work out of a later request, including an approval continuation. Full messages and tool results remain in history.

During regeneration, or once a fold has used fallback excerpts, the
[chat loop](../src/lib/chat/stream.ts) keeps subsequent folds local to that
turn. A later successful fold can still depend on incomplete evidence.
Successful regeneration [invalidates the old summary](conversation-management.md#summary-invalidation)
when it commits the replacement.

When the chat model writes a summary and the history is complete, it can reuse
the prompt prefix. The request can add fuller results for earlier excerpts as
space permits. The writer uses bounded records when it cannot reuse the prefix,
including when a different internal model writes the summary.

Older-turn summaries receive every newly covered tool call, each in the
same bounded record form the in-stream compactor uses, which keeps status, exit
code, errors, diagnostics and file changes ahead of long output. A record is up to
an eighth of the input budget in characters, between 6,000 and 24,000, so a summary
on a large model sees much more of each result, and a fold reads the results
themselves even when the model was only shown excerpts of them. Summary calls
use the saved thinking preference subject to the writer's capabilities. Summarizer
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
a call to write a draft after an eligible failure. A refusal of access to the
previous model stops that switch. Older messages without an `answeredBy`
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

## Verification

| Change | Check |
| --- | --- |
| History or provider switching | Compare the saved reply, public display and next model request after a key change, interruption or approval. See [Responses](../tests/server/openai-responses.test.ts) and [DeepSeek history](../tests/server/deepseek-request-history.test.ts). |
| Step fitting or overflow | [Context compaction](../tests/server/context-compaction.test.ts) covers refusal before and after output, pending approval and a temporary Node project with real terminal calls. Check that the follow-up reuses results without repeating work. |
| Summary coverage or access | [Background compaction](../tests/server/background-compaction.test.ts) exercises cancellation, competing writes, partial summaries and model changes. [Internal model access](../tests/server/subagent-model-access.test.ts) checks manual and automatic handling of refusals. |

These tests use deterministic model responses. Assess the quality of generated handoffs separately with [real model scenarios](testing.md#real-model-scenarios).
