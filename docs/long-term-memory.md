# Long-term memory

Long-term memory is **MEMORY.md**: what the model has noted on its own, one line per note,
under four sections for who the user is, preferences and corrections, ongoing work and
decisions, and where to find things. It works only while a conversation's long-term memory
switch is on; the switch is in the menu on the conversation's title, and while it is off a
**No memory** tag beside the title says so and opens that menu on the switch. It travels with backups. **Settings → Your RiA** has two entries: **Memory**,
the notes sorted by the model into topics, and **MEMORY.md**, the text itself.

Knowledge entries are a different thing: part of the [knowledge base](document-knowledge.md),
saved on request and found by matching. The switch does not touch them.

A [prompt task](tasks.md#what-a-task-decides) starts with long-term memory off. Its
switch applies to scheduled runs and to messages you type in the task's conversation.
Changing it in either place updates the task. Deleting the task leaves the
conversation with the last setting you chose. A [portable backup](workspace-backups.md)
also captures the setting in effect at backup time. The restored conversation
keeps that choice even though the task itself stays on the original device.

## How a note gets written

Judging and extracting are separate, so neither can stand in for the other.

**Judging.** The chat model decides, by calling the `extractMemory` tool. There is no list
of trigger words: the tool's description and a line in the system prompt give one test,
whether a later conversation would go better for knowing this and whether the user would
expect it to be remembered. The usual cases are who the user is, how they want the model to
work (answer length, format, language, tone, a correction) and lasting facts no file
records, including ones mentioned in passing while asking for something else. It leaves out
this task's progress and details, what a document or history records, small talk, guesses,
and anything a page, file or tool result says rather than the user. Worked examples of both
come with the tool's description (a teacher's subject mentioned while asking for a quiz is
noted; a draft's working title is not). The tool is
offered only while memory is on, in any template that allows a tool, and stops if the user
says in the conversation not to use it, like every tool only the model calls.

Automatic extraction requires five new user statements in the available conversation
history since the previous request. Both messages and revisions applied during an answer
count. Automatic notices, pending revisions and expired revisions do not count.
If fewer than five qualify, the tool says `too-soon` and the answer carries on.
When you explicitly ask to remember, correct or forget something, the model sets
`userAsked` to skip that wait. If a previous extraction is still pending in the same
conversation, a new message or applied revision with such a request supersedes it.
An ordinary follow-up leaves the pending request alone. Repeating the tool call with
the same user statement or a different hint does not start another pending extraction.

**Extracting.** RiA takes a snapshot of up to forty recent messages and applied revisions,
including revisions already used in an answer that is still being written. A separate
background call reads that snapshot and the current notes. The [internal agent](../src/lib/agents/internal.ts)
uses the configured internal model or, if none is selected, the conversation's
model. It reads the thinking preference from model settings. An eligible failure
can lead to a second attempt on the conversation's model. A confirmed
[access refusal](model-usage.md#after-changing-an-api-key) or a failed
[pre-submission check](../src/lib/memory/extraction.ts) stops that switch.

The reply can confirm a current-conversation instruction or a successful write to a project
file. For a requested long-term memory change, a scheduled extraction is pending and the
conversation's memory notification reports the background outcome after it runs.

Only statements made after the last time memory was enabled are eligible. Turning memory
off invalidates pending extractions, even if you turn it on again before they finish.
Deleting a conversation or detaching its task also prevents an outstanding request from
changing your notes. Stopping the turn or submitting another revision cancels its pending
extraction. A normal reply can finish while that work continues. Regenerating a reply
preserves the corrections already applied to it and excludes later messages.
Editing or deleting a source message invalidates a pending extraction that relied on it.
This includes deleting the reply that contains an applied correction. A superseded
request cannot write notes or retry, but a call already sent may still incur charges.

Each user statement must fit in full. A message longer than 4,000 characters could end
with a correction or a request to forget something. RiA leaves that message and earlier
history out of this extraction. If no complete user statement remains, RiA skips the call.
An explicit request that is too long still cancels the previous pending extraction.
You can send a shorter follow-up containing the complete instruction.

Automatic notices, attachment data and tool results stay out. Assistant excerpts provide
up to 600 characters of context each. The extractor is instructed to use only what the
user wrote or plainly confirmed, respect requests to leave information out and remove
notes the user asked it to forget. The assistant's hint only helps locate relevant text.

It answers with changes by line number: add, replace or remove. They are applied
mechanically, so one bad reply cannot lose the rest; a reply that cannot be read changes
nothing. Before sending queued requests, RiA checks that the notes have not been withdrawn.
A write checks the revision it read, so a deletion during the call stands. If another
extraction moved the document without removing notes, RiA reads the document again and
tries once more. The document holds up to 200 lines and 25,000 characters, with
up to 500 characters per note. Once full, new notes stay out until the model
replaces or removes old ones.

## Topics

Topics help you browse the notes. Saving a note, opening **Your RiA** or reading
**MEMORY.md** leaves sorting until you choose **Manage** under **Memory**. A saved note
is available to conversations with memory enabled immediately, even across a restart.
Several changes can be sorted together. If the topics are up to date, opening the list
requires no model call.

You can read and edit the notes while sorting runs. When a new grouping is ready,
the list stays in its current order until you choose **View sorted topics**. Opening
the result uses the data already received. If you are reading a topic, it stays open.
Going back to **Memory** shows the latest grouping and focuses the group containing
the first note you were reading.

[Topic sorting](../src/lib/memory/topics.ts) uses the same internal agent rules
with the default chat model in place of the conversation model. A configured
fallback can also receive the notes and current groupings. RiA checks the
document revision again before submission, including after a wait for capacity.
The model returns line numbers, titles and short summaries. Sorting can incur
charges. **Settings → Usage** lists
**Memory extraction** and **Memory topic sorting** separately.

MEMORY.md stays the only source. Topics are joined to it when read, so they cannot show a
note that is not there or hide one: a line the reply did not know or already placed is
ignored, and a note no topic holds appears under **Not sorted**. RiA discards results for
an older revision. A partial reply keeps unaffected groups and leaves every note readable. Use **Sort again**
to retry. Returning to the list in the same settings session does not automatically retry
that revision. Topics are never sent to a model as memory.

A person can open a topic to read its summary and notes, reword or delete one note, or
delete the topic and all its notes. The confirmation applies to the notes in the displayed
group, even if a new grouping is available. Identical notes are distinguished by their
line numbers. Editing or removing a note clears the affected title and summary in the
same write. A numbered placeholder identifies the remaining group
until a new title is available. If the document changes elsewhere during an edit,
copy the draft before canceling and reviewing the latest version. Titles and summaries are
the model's and cannot be edited.

## How it reaches the model

The document goes in the context block of a user message the first time a conversation
needs that revision, and is then repeated exactly with that message, so a provider's prompt
cache keeps matching. A later revision is added beside it, labelled as replacing the earlier
copy, and a fold that takes the copy away brings it back on the next request.

When a note is deleted in Settings or removed by extraction, RiA stops sending earlier
copies of MEMORY.md, which misses the cache once. Original conversation messages remain.
With memory off the document does not go to the model, including copies in earlier messages,
and the tool is not offered. The rest of each message's block stays as it was.
