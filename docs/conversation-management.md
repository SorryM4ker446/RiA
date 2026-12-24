# Conversation management

Open the management page with **Manage all conversations** below the conversations in the sidebar, or from the command palette. Browser and Electron share the same page and authenticated APIs. No search service, model key or paid API call is needed.

The management page uses compact rows and an inline search/filter bar. Changing the status or workspace applies the visible filters immediately. Choose all workspaces, an authorized workspace, or **No workspace**, and combine the choice with search, tags and archive status. The workspace filter applies before paging, including the assigned workspace of a scheduled task. Click a conversation title to open it. Each row's **More actions** menu contains archive/restore, tag editing and Markdown/JSON export. Menus support keyboard dismissal and focus restoration, and tag editing focuses its input.

## Organizing history

- Search matches literal fragments in conversation titles and all stored message text, including older messages outside the loaded chat page. Enter 2–200 characters and submit **Search**. Search returns conversations, not individual message locations; use **Load earlier messages** to read older history after opening one.
- Pinned conversations appear first, followed by last-message time and ID. Metadata edits do not change the last-message time.
- Tags are normalized with Unicode NFKC, trimmed and lowercased. Each conversation supports eight tags of up to 32 characters. Commas/control characters are invalid; duplicate normalized tags collapse into one. Tag filtering matches a complete tag.
- Archived conversations disappear from the sidebar and the default list and can be searched with **Archived** or **All**. **Restore and open** makes one active again. Archiving does not delete messages or revoke API access. It does not make a conversation read-only or stop its independent tasks/reminders.
- Select up to 50 loaded conversations to delete. The confirmation dialog lists exactly those titles. Changing filters or refreshing clears selection. Deletion is irreversible; an invalid, missing or foreign ID rejects the entire batch without deleting any conversation. Shared media references are retained, and unreferenced files still require the separate storage-cleanup confirmation.

The manager loads 30 conversations at a time. It refreshes after conversation changes and when the window regains focus. Pinning, archiving and new messages can change the order between requests.

## In-conversation navigation

The transcript's left edge provides a compact question locator when two or more
messages including a question are loaded. Each mark represents one user question.
The centered marks grow outward from their midpoint. The current mark is longer and follows the reader's position. Long lists scroll within a fixed-height rail and fade at edges with more marks. Hover or focus a mark to preview the question,
then click or press Enter to scroll there without focusing or outlining the
message. Arrow keys move between marks; Home/End select the first/last loaded mark.
Transparent previews fade and slide on hover. Reduced-motion preferences disable
these transitions and animated jumps.
During a smooth jump, the target stays selected instead of highlighting each
question passed along the way. Scrolling manually releases that selection and
resumes tracking the reader's position. Hover previews include the associated
answer excerpt; the directory lists only user questions.

**Conversation outline** opens a transparent, compact scrollable list of user questions;
narrow screens show only this button to preserve reading space. There are no
position counters or separate entries for replies. Replies whose preceding
question has not been loaded are omitted until that question is fetched.
Use its earlier-history control or the
existing **Load earlier messages** button to load another page. Loading preserves the reading
position and adds those questions to the locator; opening the locator does not
fetch history automatically. Attachment-only questions use filenames as excerpts.

Jumping into earlier content during a streamed reply pauses automatic following.
**Jump to latest** appears when new output arrives below the viewport and resumes following the answer when clicked. Switching conversations hides the old
locations while history loads, and editing/deleting messages updates the existing
locator. Navigation does not change messages, the composer draft or model context,
and makes no model calls. It adds no persistent state, API or database migration.

## Text exports

Each conversation offers **Export Markdown** and **Export JSON**. Downloads include all messages in chronological order, status, organization fields, retained document citation excerpts, and private-media references. They do not include raw tool inputs/outputs, approval tokens, local media paths, provider settings or media bytes. Markdown renders message bodies as literal fenced text to keep untrusted message markup inactive. JSON uses `formatVersion: 1`.

Exports are text snapshots, not restorable backups. Private references such as `/api/media/:id` still require the original application and authorized user; they are not portable public download links. Unavailable or legacy embedded media is omitted and marked. Export does not migrate legacy media or modify messages. Message text and citation excerpts may themselves contain information supplied by the user or model; exports are **not** a secret-redaction service. Treat downloaded files as private, even though configuration credentials are not collected.

One export allows at most 5,000 messages, 32 MiB of stored source content and 16 MiB of serialized output. Larger exports return `413 PAYLOAD_TOO_LARGE` without a partial file. There is no streaming/archive backup mode. Downloaded files are outside the application's managed-media cleanup.

## API contract

All operations require normal ownership/session and desktop Host/Cookie checks. See [API security](api-security.md).

| Endpoint | Input and response |
| --- | --- |
| `GET /api/conversations` | Optional `q`, `tag`, `state=active\|archived\|all`, `workspace=none\|id:<grant-id>`, `limit=1..100` and opaque `cursor`. Defaults to active in all workspaces, 30 rows. The first unfiltered active page includes authorized `workspaces` with `hasActiveConversations` calculated across all pages. |
| `POST /api/conversations` | Optional `workspaceGrantId` assigns an active directory grant as part of creation. An unavailable grant returns `409 CONFLICT`. |
| `GET /api/conversations/:id` | Summary with `pinned`, `archived`, `tags`, timestamps and `messageCount` |
| `PATCH /api/conversations/:id` | At least one of `title`, boolean `pinned`, boolean `archived`, string-array `tags`, or `workspaceGrantId` (an active directory grant ID, or `null` to clear; an unknown or withdrawn grant returns `409 CONFLICT`); returns updated `data`, including `workspaceGrantId`; title keeps the existing 60-character display truncation, and a `title` is the user's name for it (`titleSource: "manual"`) unless sent with `titleSource: "auto"` (the page's placeholder from the first message) |
| `POST /api/conversations/bulk-delete` | `{ "ids": ["chat-id"], "confirm": true }`; 1–50 unique IDs, 16 KiB body; returns `data.deletedCount` |
| `GET /api/conversations/:id/export?format=markdown` | `markdown` (default) or `json`; attachment response with safe filename, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` |

Unknown/duplicate query parameters and invalid fields return the shared error envelope. Search, export and bulk-delete have separate per-instance quotas of 30, 6 and 10 requests per minute. Default list reads are not charged as searches. Cursor scope includes query, tag, archive status and workspace. Start at the first page when changing a filter.

The sidebar reads a project's own pages with `group=project` and `workspace=id:<grant-id>`. This scope lists active conversations assigned to the project and skips the pinned and scheduled sections. Its cursors are scoped to the project list.

## SQLite migration and maintenance

The SQL migration adds organization fields, tag relations, and SQLite FTS5 trigram tables for titles and message text. It backfills existing records and uses triggers for inserts, edits, regeneration and deletion cascades. Stable application IDs connect the index to records even after SQLite `VACUUM`; ID tokens are used internally for efficient index maintenance, not searched by the conversation API. Known structured message formats contribute only their text, excluding media payloads and tool internals. Malformed structured messages remain stored but contribute no search text.

Queries of three or more Unicode characters use case-insensitive trigram matching. Two-character queries use a literal scan fallback (SQLite's built-in lowercase folding covers ASCII). This is substring search, not semantic retrieval, token ranking or accent/Unicode normalization of message text. Very large histories and two-character scans can be slower. No large-corpus performance guarantee is implied by functional tests.

FTS tables/triggers are intentionally managed by SQL migrations, outside the Prisma schema models. Keep them when reviewing generated migrations or introspection changes. Indexes duplicate searchable text inside the private database and increase its size; they contain the same private message content as the source records. Do not copy them to a public directory.

Desktop startup backs up an existing database before applying pending migrations. Local Web migration commands do not create that backup automatically: back up an existing database before migration. Automatic tests use isolated databases, media and download directories. They verify legacy backfill, punctuation/Chinese search, archive restoration, atomic deletion, export boundaries, authenticated browser downloads and actual Electron downloads after a service restart. Installer upgrade/uninstall/reinstall acceptance remains a separate release check.

## Conversations in the sidebar

The conversation area scrolls independently below the fixed navigation links. Scroll over a section heading, between sections, or along the right edge to move through all sections. **Manage all conversations** stays below this area. Each conversation appears once, in this order:

- **Pinned** — pinned conversations. Can be folded.
- **Scheduled tasks** — conversations a scheduled task writes into. Can be folded.
- **Projects** — authorized workspaces with at least one unarchived conversation, including pinned and scheduled conversations. To start using a newly authorized workspace, choose it in a conversation's workspace picker. The project then expands into place. Its header toggles the group, and the open conversation carries the selection highlight. Its **+** starts a conversation in that workspace and appears on hover, with keyboard focus or on touch screens. The sidebar uses project names. The management filter includes all authorized workspaces and displays paths below duplicate names.
- **Conversations** — conversations without a workspace. Its **+** always starts a conversation without a workspace.

Each group lists its conversations most recently active first, without dates. Pinned, scheduled and per-project lists show up to four rows at once. The regular Conversations list shows up to eight. In shorter windows there can be less room. Opening a project loads its conversations even when they are older than the current sidebar page. Project lists load their own older conversations as they scroll. Each list scrolls within its visible area and keeps the surrounding sections in place, even when the sidebar clips part of the group. Scroll over the headers or sidebar gutter to move the whole conversation area. Folding is remembered in this browser. A title cut short shows in full when pointed at.

On a window too short for everything, the navigation drops its small group names and tightens, so the list keeps room; on a window narrower than 1024 px the sidebar folds and shows over the page when its button is pointed at, or stays when pinned.

Each row shows its title and a dot when the conversation needs attention. The **⋯** menu offers rename, pin, archive and delete. Deleted rows collapse in place. If the open conversation is deleted or archived, the next available conversation from its workspace opens first. Only projects with active conversations remain in the sidebar. Changing the workspace keeps the current conversation open and reveals its new position. Revoking a workspace collapses its group and clears the workspace association while retaining the conversations. Pinned and scheduled conversations keep their sections, and the rest return to **Conversations** in activity order.

The dot means one of five things, also read out to screen readers:

- **Task running** — its scheduled task is running now.
- **Queued** — the answer's next model call waits for a place (a hollow ring).
- **Answering** — an answer is being written in it: in this window, in another one, or one this window started and then left.
- **Waiting for your approval** — its latest answer asks for an approval.
- **New answer** — an answer ended there that has not been opened yet. Opening the conversation clears it; the conversation open in chat never shows it.

Clicking a row opens that conversation in chat and keeps the loaded sidebar pages. Scroll down at the bottom of the sidebar or a project list to fetch older conversations. For a slow request, a small progress indicator appears over the list without moving existing rows. If a request fails, scroll down again to retry. The sidebar refreshes the list after changes to conversations or tasks and when the window returns to view. A read receipt refreshes the affected row. There is no polling. The chat page and the sidebar share one list.

## Several conversations at once

An answer belongs to the service, not to the page that asked for it. Switching to another conversation, going to another page or reloading leaves the answer being written; several conversations can answer at once. Opening a conversation that is answering shows the answer from where it has got to and follows it to the end, with **stop** available. A window keeps reading the answers of the conversations it left, so switching back and forth between conversations that are answering shows each at once where it has got to, still being written, without loading or catching up; it does this for up to two such conversations besides the one open (each holds a connection, and a browser allows only a few), and one beyond that catches up from the service when opened again. Conversations not answering are kept as they were last seen, up to six, so going back to one is immediate; what is saved is then read again and replaces it if anything changed elsewhere. A conversation answers one turn at a time. What you write there while it answers can be queued (Enter, or **Queue to send** beside **stop**): queued messages show above the composer, where each can be edited or removed, and are sent in order once the answer ends and no approval is waiting. A queued message the chosen model cannot take (no model chosen, or images for a model without image input) stays queued and the queue says why, until the model is changed or the message edited or removed. The queue belongs to the conversation and uses the same storage as drafts. A tool or skill choice is not queued.

### When every place is taken

How many model calls are in flight at once is **Maximum concurrent calls** in Settings → Models, 8 unless changed. A place is taken by a call only while it is in flight: an answer that is running its tools, a command or a build holds none, so any number of conversations and tasks can be answering at once. A call past the limit is not refused: it waits, its conversation shows **Queued — n ahead** and a hollow dot in the sidebar, and it goes on by itself when a place frees up. Your own conversations' calls go before tasks' calls. An answer starts, and your message is saved, at once; **stop** takes a waiting call out of the queue.

When the provider is busy or rate-limited, a call is retried with growing waits, or after the wait the provider asks for (up to a minute), about half a minute in all; the answer says **The service is busy — retrying in n s (attempt n)** meanwhile. With a fallback model configured, the failing model gets two quick retries and the fallback takes over.

When an answer ends while its conversation is not open, the row gets the **New answer** dot. In the desktop app, when the RiA window is not in front, a system notification also says the answer is ready (or waits for approval, or could not be finished); clicking it opens the conversation. Tasks keep their own notification setting instead.

The service keeps running answers only while it runs: an answer still being written when the application quits is lost, as before, and its run record says it was interrupted.

## Tool activity and results

While RiA works, up to five lines show recent tool activity. A pulsing dot marks the current action. File and directory operations can show names, and consecutive batches can share a line. Closing the reasoning by hand leaves activity visible. When answer text starts, the reasoning folds first, then the activity fades away. Later tool calls can show activity again. Copying the answer excludes these lines.

Open **Execution records** above the composer to inspect individual operations. For file batches, each path has its own outcome. New records also identify writes, removals and directory operations. Older records show the information available when the operation ran. A partial batch keeps a short warning beside the answer. Check the affected paths before repeating an uncertain change.

Background agents keep their own cards after the main reply finishes. Their execution details use the latest available report. Repeated image reads of the same version and duplicate download links share an entry. When there are more than three distinct images and downloads, expand the group to access them.

## Changing a task while it runs

While RiA answers, **Enter** queues a new message for the next turn. Choose **Steer** or press **Ctrl+Enter** (**⌘+Enter** on macOS) to give the running task a text-only instruction. **Shift+Enter** adds a line. **Esc** in the composer stops the answer when no menu is open. Attachments, workspace references, tool choices and skills belong in a separate message.

You can also choose **Steer** on a queued text message. This leaves your current draft and the order of the other messages intact. RiA pauses automatic sending for the selected message before contacting the service. If confirmation is missing, check the turn's updates before editing or removing the message. Retrying on the same task uses the original request ID.

While an update is waiting, open the line above the composer to review pending instructions. Once the model receives an instruction, that line clears and the instruction appears on the right, between the earlier output and the continuation. It belongs to the same answer. Copying the answer excludes these instructions. Expired updates stay marked as unused. Older replies without recorded positions show applied instructions together at the beginning.

When RiA starts working from your update, the previous reasoning folds above it. Open that section to review the reasoning the model shared and the outcomes of its tool calls. New activity appears below your update. Instructions included in the same model request appear together. Each section shows its own reasoning time when available. Hidden reasoning has no text to expand. Detailed results remain in the execution history.

Regenerating an answer, including after editing its question, keeps the applied instructions at the beginning of the replacement answer. If confirmation is lost, RiA keeps the draft and its request ID. Check the reply, retry the same update while the original task is running, or edit the draft to send it as a new message.

The model can revise a text answer in the same turn. A tool proposed before the update can be skipped, and RiA requests cancellation of related sub-agents. Check execution history for operations that already started. An update cannot reverse a file change, command, external request or charge.

When an action is waiting for approval, **Enter** queues a follow-up and leaves the decision open. The steering shortcut cannot decline an action. Choosing **Decline & steer** rejects the pending requests on that reply before sending your new instructions. Review any new approval on its own terms. If sending fails after the refusal, the refusal still stands.

A turn accepts up to eight updates of at most 4,000 characters each, with a combined limit of 8,000. Leaving and reopening the conversation reconnects to its running answer. A stopped or expired update never moves to a later answer. If the service exits before the next model step, check the stored task and repeat any missing instructions before resuming.

## Unsent drafts

RiA saves the composer for each conversation. A saved draft survives switching pages and restarting the app for up to 14 days after the last edit. A rejected message returns with its full text, including text over the submission limit that must be shortened before sending again. If storage fails while moving a new draft into a conversation, use the retry action before refreshing or closing the window. Unsaved changes held only in memory cannot survive a restart.

If several drafts were recovered from older installations before a conversation was selected, open a conversation with an empty composer and use the restore action to review them one at a time. Restoring a draft does not send it.

If another window takes or changes a failed message during editing, the local edit gets its own held copy for review. Check the text before resending. If the queue cannot be decoded, RiA keeps the original data and warns you to check the conversation history. It can still reconcile independent submissions. In browser development, moving between the queue and composer temporarily holds the message so an interrupted transfer cannot automatically send an editable copy.

The desktop app stores drafts, queued messages and pending submissions in its active data folder. They remain available when the local service starts on a different port. When moving a message between these records, the desktop store checks the source and destination and commits all changes together. A write that fails leaves the recoverable source in place. Concurrent windows can change independent records without overwriting the other window's update.

During upgrade, RiA imports earlier composer data from the current web origin and from previous desktop ports still recorded in its retained launch logs. For each origin, the current draft key takes precedence over its older alias. Expired drafts are skipped. A failed scan can be retried at the next launch. RiA keeps distinct recovered drafts in the editable message queue when there is already a draft in the composer. Imports are recorded durably so a later restart cannot bring back a record that has already been processed. Older origins absent from the retained logs cannot be located by this migration. An unreadable or over-capacity record is left in its original storage for a later recovery attempt.

Attachments are uploaded when they are chosen, and the draft keeps the reference the server returned rather than the file: a file cannot be handed back after a reload, a reference can, so a draft is still sendable after a restart. An uploaded attachment that is never sent becomes an unreferenced file, which the media store's existing grace-period cleanup reclaims — an abandoned draft costs disk for a while and nothing more.

When you send a message, the composer clears and the client keeps a pending copy until the service confirms the write. If the service refuses the submission, the draft returns to its conversation. If you have already started typing there, the refused message stays available to edit or remove in the queue. A saved question remains in history even if the model fails or you stop the answer.

If a connection drops before confirmation, the client checks the message ID against the conversation and catches up on replies once it confirms the write. Each pending copy is stored separately. A second window waits for the sending window to confirm or check the write before recovering it. Queued messages keep their ID across windows so they are sent only once. Editing a queued message into an empty composer also checks for a draft saved in another window. When the service is unreachable, pending copies stay on hold until history reloads and each check succeeds. Pending copies never send automatically.

Replacing or deleting an assistant reply also closes automatic delivery for background reports launched by that reply. The underlying execution records remain available. A failed regeneration leaves the original reply and its pending reports intact. The chat page waits for the regeneration's service turn to settle and synchronizes the saved history before using it for another request.

In a browser, drafts and queued messages continue to use local storage under `ria.chat.*` keys. The conversation/task panel layout is also stored in local storage. Values from before the RiA rename, under `private-ai.chat.*`, retain their compatibility handling; the panel layout is applied from either key before the first paint. A value already saved under the current layout key wins over the old one.

## Conversation titles

A new conversation is titled with its first message until a short title is written for it
(`src/lib/chat/conversation-title.ts`). Once a turn of the user's is answered, the internal
sub-agent model reads the recent conversation (up to eight messages, about 1,800 characters)
and writes a title of at most 36 characters in the user's language, or none while the
conversation is only a greeting or a vague opener. Naming can run again after the next text turn,
up to three attempts. If none writes a title, the first message stays the title. The title is
written once and kept: it names the task the conversation was opened for. Naming never holds
up the answer (it starts when the turn ends, outside the turn's own place for calls), and a
failed or malformed reply leaves the title as it was. When to name was compared with a real
model (GPT-6 Luna) on a greeting before the request, a clear task, a request made over several
turns, a long first message, in Chinese and English: naming from the first message alone
titled greetings ("请求帮助", "General conversation"), while asking after each message with
leave to wait named every one by its task. This follows Codex's thread titles (a short
model-written task title, with the first message standing in until then) and Claude Code's
session names.

`chats.titleSource` says who the title is from: `auto` for the placeholder made from the first
message (the only title a model may replace), `named` once a title was written or given up on,
or for a title from elsewhere (a task's name, an older conversation, a restored backup), and
`manual` once the user renamed it. Renaming always wins, also while a title is being written.
An upgrade recovers automatic naming on legacy stock-title conversations that had no user
messages when title sources were first introduced. They can be named after the next text turn.
`POST /api/conversations` keeps a given `title` as the user's unless it comes with
`titleSource: "auto"` (the page's own placeholder). Sending no title creates an empty
conversation with a placeholder. The first saved user text can fill it in the same
transaction. `PATCH` with a `title` marks it `manual` unless the request specifies the
legacy automatic placeholder update. A placeholder keeps at most 36 characters of the
first message (marked as cut), as long as a written title. A title the user gives keeps up to 60.
The top bar shows the title while space permits, with the full title available on hover when
it is truncated and in its keyboard-accessible menu.

## Stopping a turn

While a turn is running, the send control is replaced by **stop**. Stopping asks the service to stop the turn, wherever it was started: whatever the model produced stays on screen and is stored once, as an interrupted answer. Leaving the conversation does not stop it. Stopping does not mean the provider stopped billing for what it had already produced.

A stop carries the identity of the turn shown when it was pressed. The request that starts a turn and any window that reconnects to it share that identity, including turns without tools and repeated sends of the same message. A late stop leaves the next turn running.

Another window's changes reach this one when it is not reading a turn of its own: a conversation that was empty here gets its first turn, and a message shown here that was updated elsewhere (an approval answered in another window, an answer finished there) is replaced by the saved version. A history read that comes back after something happened here (an answer started or ended) is older than what is shown and replaces nothing.

## Keyboard and copying

- User bubbles omit the role header. Edit and delete controls appear just below
  the bottom right corner on hover or keyboard focus, without changing bubble
  size. Touch devices keep these controls visible.
- **Enter** sends, **Shift+Enter** adds a line; an Enter that is part of an input-method composition does not send.
- A draft image thumbnail opens the shared media viewer. Closing it returns focus to the thumbnail and preserves the draft.
- **Escape** closes the context menu or a delete confirmation. In the composer with those closed, it stops a running turn.
- Right-click, press the menu key, or press **Shift+F10** in the composer to open its editing menu. It opens by the pointer or caret and adjusts near the window edges. Switching conversations starts a fresh undo history for the draft editor. Paste replaces selected text or inserts at the caret. When the clipboard carries both files and plain text, the files attach and the text goes into the draft.
- In a message body or code block, the context menu copies the selection or selects that body or code block. Scrolling the chat dismisses the menu. Pressing **Escape** after opening it on an image restores the selection you had before opening it. **Copy image** puts the picture on the system clipboard. Copying a selection with text and pictures supplies rich HTML and plain text, with tabs between table cells. Pasting that selection into RiA inserts the text in the draft and adds the embedded images as attachments. If the images exceed paste limits, the text is kept and RiA reports why the images could not be attached.
- Every answer has a **copy** control. A code block has a header with its language and its own **Copy** control — selecting text across a scrollable code box is a poor substitute. When the clipboard is unavailable the answer is not interrupted and the text stays selectable.
- **Code, formulas and diagrams.** A code block whose fence names a language highlight.js knows is highlighted, in colours for the light and the dark theme; a fence without a language stays plain text (no guessing). Formulas are typeset with KaTeX: `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` displayed, scrolling sideways when wider than the answer. A dollar sign before a number is read as a price ("$5 and $10" stays text) unless what follows it looks like a formula. A ```` ```mermaid ```` block is drawn as a diagram, in Mermaid's strict mode and in colours for the current theme; **Source** shows the text, and a diagram that does not parse shows its source with Mermaid's message. These libraries load only when an answer needs them. Code is highlighted as it streams, so a finished answer looks as it did while it was written; a formula or diagram waits until its block is finished, so a half-written one is never typeset or drawn. Rendering stays behind the sanitiser; KaTeX runs after it on the formulas alone and does not allow its HTML-producing commands.

## Following the scroll

Sending a short message keeps the viewport in place when the message is already fully visible. Otherwise, RiA scrolls to show it. A message taller than the viewport stays in place when its opening is visible. When the opening is offscreen, RiA scrolls to it and holds that position for reading. Manual scrolling can interrupt the positioning animation. Reduced motion makes the positioning immediate.

The transcript follows incoming content while the reader is at the bottom. Scrolling up preserves the reading position. **Jump to latest** appears when new output reaches below the viewport. A pending media-generation indicator keeps the button hidden until a result arrives. The button scrolls smoothly to the latest output, including during a streamed reply. Manual scrolling can interrupt the trip. Reduced motion goes directly to the bottom, and arriving at the bottom resumes following.

## Summary invalidation

Editing, deleting or successfully regenerating history clears the stored compression
and increments its history revision in the same transaction. Saving a new message
changes neither. Rewriting a saved message, as an answer continuing after an approval
does, increments the revision and clears the summary unless the summary provably ends
before that message. Summaries are built from stored message content rather than a
stale browser transcript. Stored messages use the same bounded record form as in-turn folds, without replaying
approval metadata, reasoning or attachment bytes.
A model result is saved only if the history revision
still matches; a slower result cannot restore obsolete decisions after an edit.
A missing covered message causes fallback to existing bounded history excerpts.
Cached summaries are reused only when both revision and covered identity match.

Where the summary ends, the transcript shows a marker that opens to what it says.

The additive migration drops earlier unverifiable summaries while preserving all
original messages. Desktop startup snapshots existing data before this migration.
Versioned summaries survive portable restore with remapped message identities;
legacy or inconsistent summary evidence is discarded and can be recomputed later.
This is compression invalidation, not deletion of the conversation history.

Row menus in the sidebar open from the keyboard and return focus to their button when dismissed; cancelling a rename keeps the title. Export actions on management cards use the same icon-and-button treatment as the other secondary actions.
