# Conversation management

Open the management page with **Manage all conversations** below the conversations in the sidebar, or from the command palette. Browser and Electron share the same page and authenticated APIs. No search service, model key or paid API call is needed.

The management page uses compact rows and an inline search/filter bar. Changing the status or workspace applies the visible filters immediately. Choose all workspaces, an authorized workspace, or **No workspace**, and combine the choice with search, tags and archive status. The workspace filter applies before paging, including the assigned workspace of a scheduled task. Click a conversation title to open it. Each row's **More actions** menu contains archive/restore, tag editing and Markdown/JSON export. Menus support keyboard dismissal and focus restoration, and tag editing focuses its input.

## Organizing history

- Search matches literal fragments in conversation titles and all stored message text, including older messages outside the loaded chat page. Enter 2–200 characters. Search and tag filters apply after a 300 ms pause or when you press Enter. With an input method, finish choosing characters first. Open a matching conversation and use **Load earlier messages** to read older history.
- Pinned conversations appear first, followed by last-message time and ID. Metadata edits do not change the last-message time.
- Tags are normalized with Unicode NFKC, trimmed and lowercased. Each conversation supports eight tags of up to 32 characters. Commas/control characters are invalid; duplicate normalized tags collapse into one. Tag filtering matches a complete tag.
- Archived conversations disappear from the sidebar and the default list and can be searched with **Archived** or **All**. **Restore and open** makes one active again. Archiving does not delete messages or revoke API access. It does not make a conversation read-only or stop its independent tasks/reminders.
- Select up to 50 loaded conversations to delete. **Load more** and bulk deletion pause while a filter edit is pending. Applying different filters clears the selection. Refreshing the current results keeps only selected conversations still listed. If the confirmed list of conversations or their titles changes, the dialog closes so you can review the new selection.
- Deletion is irreversible. An invalid, missing or foreign ID rejects the entire batch without deleting any conversation. Shared media references are retained, and unreferenced files still require the separate storage-cleanup confirmation.

The manager loads 30 conversations at a time. It refreshes after conversation changes and when the window regains focus. Pinning, archiving and new messages can change the order between requests. Relative time labels update every minute without fetching the list again.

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

## Reading a reply in progress

RiA displays new text immediately. While the model writes, a few recent words fade in and a small star marks the end of the text. Returning to a conversation shows its backlog without replaying the animation. Word fades turn off when you enable reduced motion or forced colors in system settings.

An answer can contain updates before a tool runs and a conclusion afterwards. When RiA can identify a separate answer in a normally completed turn, **Earlier output** opens the preceding text above it. Selecting text or focusing a control there keeps it open when the answer finishes. If the boundary is unclear, the text remains together. Interrupted replies and turns awaiting a decision keep the text received so far visible.

Footnote links move to a note in the same reply. The return link moves focus back to its reference, including when several references point to the same note.

## Text exports

Each conversation offers **Export Markdown** and **Export JSON**. Downloads include all messages in chronological order, status, organization fields, retained document citation excerpts, and private-media references. They do not include raw tool inputs/outputs, approval tokens, local media paths, provider settings or media bytes. Markdown renders message bodies as literal fenced text to keep untrusted message markup inactive. JSON uses `formatVersion: 1`.

Exports are text snapshots, not restorable backups. Private references such as `/api/media/:id` still require the original application and authorized user; they are not portable public download links. Unavailable or legacy embedded media is omitted and marked. Export does not migrate legacy media or modify messages. Message text and citation excerpts may themselves contain information supplied by the user or model; exports are **not** a secret-redaction service. Treat downloaded files as private, even though configuration credentials are not collected.

Exports include the full reply, even when earlier output is collapsed. JSON keeps the original text and lists applied user instructions in `updates` with their UTF-16 `textOffset` when available. Markdown interleaves those instructions with the reply. When older messages lack reliable positions, the instructions follow the complete reply.

One export allows at most 5,000 messages, 32 MiB of stored source content and 16 MiB of serialized output. Larger exports return `413 PAYLOAD_TOO_LARGE` without a partial file. There is no streaming/archive backup mode. Downloaded files are outside the application's managed-media cleanup.

## API contract

All operations require normal ownership/session and desktop Host/Cookie checks. See [API security](api-security.md).

| Endpoint | Input and response |
| --- | --- |
| `GET /api/conversations` | Optional `q`, `tag`, `state=active\|archived\|all`, `workspace=none\|id:<grant-id>`, `limit=1..100` and opaque `cursor`. Defaults to active in all workspaces, 30 rows. The first unfiltered active page includes authorized `workspaces` with `hasActiveConversations` calculated across all pages. |
| `POST /api/conversations` | Accepts optional `id`, `title`, `titleSource`, `assistantTemplateId`, `modelPreferences` and `workspaceGrantId`. An unavailable grant returns `409 CONFLICT`. |
| `GET /api/conversations/:id` | Summary with `pinned`, `archived`, `tags`, timestamps and `messageCount` |
| `PATCH /api/conversations/:id` | Submit a nonempty set of changes to the title, pinned or archived state, tags, workspace, approval rule, memory setting, assistant or model selection. To [mark the conversation read](local-api.md), send `unread: false` with the `readThrough` value from the newest message page displayed in the window. A newer reply stays unread. Returns the current summary. |
| `POST /api/conversations/bulk-delete` | `{ "ids": ["chat-id"], "confirm": true }`; 1–50 unique IDs, 16 KiB body; returns `data.deletedCount` |
| `GET /api/conversations/:id/export?format=markdown` | `markdown` (default) or `json`; attachment response with safe filename, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` |

Conversation updates use the [mutation schema](../src/lib/conversations/mutations.ts).

- A supplied `title` is manual unless paired with `titleSource: "auto"` for a placeholder. Tags are deduplicated and sorted.
- Set `workspaceGrantId` to an active grant ID or `null` to clear it. A withdrawn or unknown grant returns `409`. `approvalRule` selects the [approval policy](terminal-tools.md#approval-rules).
- Send `assistantTemplateId` separately from the `ephemeral` memory override. `ephemeral: true` switches long-term memory off. A [task](tasks.md) owns its folder, approval rule and memory setting and uses the general assistant.
- `modelPreferences` includes `modelMode` and two nullable selections, `selectedChatModel` and `selectedImageModel`. Conversations that used video mode, including those that inherited it from the workspace, reopen in chat mode. Review messages queued before the upgrade. **Send first message** sends just the first one. Choosing a chat model resumes the queue in order once the selection is saved. Messages queued in chat after the upgrade resume normally after a restart.
- **Regenerate** applies to chat answers in chat mode. Editing a prompt in image mode or revising the prompt for a standalone image starts a new turn in the selected mode. To repeat a generation with the original image settings, use the [media library](media-library.md).
- Historical videos and failed video requests have no retry action. Sending a revised prompt starts a new turn and preserves the original exchange.

Unknown/duplicate query parameters and invalid fields return the shared error envelope. Search, export and bulk-delete have separate per-instance quotas of 30, 6 and 10 requests per minute. Default list reads are not charged as searches. Cursor scope includes query, tag, archive status and workspace. Start at the first page when changing a filter.

The sidebar reads a project's own pages with `group=project` and `workspace=id:<grant-id>`. This scope lists active conversations assigned to the project and skips the pinned and scheduled sections. Its cursors are scoped to the project list.

The [message API](local-api.md#conversation-and-message-pagination) returns a [display copy](../src/lib/conversations/message-view.ts) with visible steps. Private replay fields and saved request context stay in the service. The next request restores [compatible history](context-management.md#history-and-reasoning-replay) from matching saved messages.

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

Row menus in the sidebar open from the keyboard and return focus to their button when dismissed. Cancelling a rename keeps the title. Export actions on management cards use the same icon-and-button treatment as the other secondary actions.

## Several conversations at once

Each conversation runs one turn at a time. You can switch chats, reload the window or send RiA to the tray while an answer is in progress. As long as the desktop service is running, reopening the conversation reconnects you to that answer. **Stop** is available after reconnecting.

A **New answer** dot marks a conversation that finished while you were elsewhere. When the desktop window is in the background, a system notification can take you to a finished answer, an approval or a failure. Scheduled tasks have their own notification setting.

### Queuing follow-ups

While RiA answers or waits for an approval, press **Enter** or choose **Queue** to save a follow-up for a separate turn. You can queue up to ten messages per conversation. Wait for attachments to finish uploading first. Clear any selected tool or skill before queuing.

- Open the conversation to send queued messages in order. RiA waits until history is ready, the previous turn has ended and there is no pending question or approval.
- To change a queued message, empty the composer first, then move the message back for editing. You can also remove a message or [use it to steer the current answer](#changing-a-task-while-it-runs).
- If the first message is held, check the reason above the composer. Select a compatible model for an image, or edit or remove a failed message. For an unconfirmed steering update, check the reply before resending. Later messages wait their turn.

### When every place is taken

**Queued — 2 ahead** or **Queued — starting next** inside an answer means the current request is waiting for a model call to finish. It starts automatically when a place opens. **Stop** withdraws a waiting request.

**Settings → Models → Maximum concurrent calls** defaults to eight. Running a command or waiting for a tool result leaves the model slot free. Interactive calls take priority over scheduled calls. If the provider is busy, RiA can show a retry countdown or use a [configured fallback](model-usage.md#optional-fallback).

## Tool activity and results

While RiA works, up to five lines show recent tool activity. A pulsing dot marks the current action. File and directory operations can show names, and consecutive batches can share a line. Closing the reasoning by hand leaves activity visible. When answer text starts, the reasoning folds first, then the activity fades away. Later tool calls can show activity again. Copying the answer excludes these lines.

Open **Execution records** above the composer to inspect individual operations. For file batches, each path has its own outcome. New records also identify writes, removals and directory operations. Older records show the information available when the operation ran. A partial batch keeps a short warning beside the answer. Check the affected paths before repeating an uncertain change.

Background agents keep their own cards after the main reply finishes. Their execution details use the latest available report. Repeated image reads of the same version and duplicate download links share an entry. When there are more than three distinct images and downloads, expand the group to access them.

## Changing a task while it runs

| What you want to do | Action | What happens |
| --- | --- | --- |
| Correct the running task | **Steer** or **Ctrl+Enter** (**⌘+Enter** on macOS) | RiA adds your instruction to the same answer at the next model step. |
| Ask for something afterwards | **Queue** or **Enter** while RiA is working | The message waits for its own turn. |
| Answer a question from RiA | Choose an option or type an answer and press **Enter** | The paused task continues with your [answer](plans-and-questions.md#questions-askuser). |
| Change course at an approval | **Decline & steer** | RiA declines pending actions on that reply, then sends your instructions as a new message. |

Use **Steer** for plain text. Send attachments, workspace references, tool choices and skills separately. You can also choose **Steer** on a queued text message without changing the draft or the order of the other messages. Each turn accepts up to eight updates of at most 4,000 characters each, with a combined limit of 8,000.

At an approval, **Enter** queues a follow-up and leaves the decision open. The steering shortcut cannot decline an action. If sending fails after **Decline & steer**, the refusal still stands. Review any new approval separately.

### Following several updates in one answer

While an instruction is pending, click the line above the composer to open its steering history. **Waiting for the next step** means RiA has received it. Once included in the model input, the instruction moves into the reply. Check the result to see how the model acted on it. **Not applied** means the instruction expired. It will never move to a later turn.

Each applied update appears on the right between the earlier output and the continuation. For example, if you change the scope after a search and then change the output format after a file read, the search stays above the first update and the file read stays between the two. Several instructions sent to the model together appear together in the order you gave them.

Expand an earlier section to review any reasoning the model shared, the time spent reasoning when available and the outcomes of its tool calls. New activity and answer text follow your update. Reopening the chat preserves this order. Older replies without recorded positions group applied instructions at the beginning.

- An applied update is part of the answer. It has no separate edit, delete or retry action. **Copy** on the answer leaves out your steering instructions.
- Regenerating an answer, including after editing its question, places the applied instructions at the beginning of the replacement answer.
- If confirmation is lost, RiA keeps the draft or holds the queued message. Check the reply first. Retrying the same update on the running task reuses its request ID. If the task ended, include any missing instructions in a new message.

RiA can skip a proposed tool call and request cancellation of sub-agents working on the earlier plan. An action that already started may still finish. Check [execution records](execution-history.md) before repeating a command, file change or external request. Steering cannot undo earlier effects or charges.

## Unsent drafts

RiA saves the composer for each conversation. A saved draft survives switching pages and restarting the app for up to 14 days after the last edit. A rejected message returns with its full text, including text over the submission limit that must be shortened before sending again. If storage fails while moving a new draft into a conversation, use the retry action before refreshing or closing the window. Unsaved changes held only in memory cannot survive a restart.

If several drafts were recovered from older installations before a conversation was selected, open a conversation with an empty composer and use the restore action to review them one at a time. Restoring a draft does not send it.

If another window takes or changes a failed message during editing, the local edit gets its own held copy for review. Check the text before resending. If the queue cannot be decoded, RiA keeps the original data and warns you to check the conversation history. It can still reconcile independent submissions. In browser development, moving between the queue and composer temporarily holds the message so an interrupted transfer cannot automatically send an editable copy.

The desktop app stores drafts, queued messages and pending submissions in its active data folder. They remain available when the local service starts on a different port. When moving a message between these records, the desktop store checks the source and destination and commits all changes together. A write that fails leaves the recoverable source in place. Concurrent windows can change independent records without overwriting the other window's update.

During upgrade, RiA imports earlier composer data from the current web origin and from previous desktop ports still recorded in its retained launch logs. For each origin, the current draft key takes precedence over its older alias. Expired drafts are skipped. A failed scan can be retried at the next launch. RiA keeps distinct recovered drafts in the editable message queue when there is already a draft in the composer. Imports are recorded durably so a later restart cannot bring back a record that has already been processed. Older origins absent from the retained logs cannot be located by this migration. An unreadable or over-capacity record is left in its original storage for a later recovery attempt.

Attachments are uploaded when they are chosen, and the draft keeps the reference the server returned rather than the file: a file cannot be handed back after a reload, a reference can, so a draft is still sendable after a restart. An uploaded attachment that is never sent becomes an unreferenced file, which the media store's existing grace-period cleanup reclaims — an abandoned draft costs disk for a while and nothing more.

When you send a message, the composer clears and the client keeps a pending copy until the service confirms the write. If the service refuses the submission, the draft returns to its conversation. If you have already started typing there, the refused message stays available to edit or remove in the queue. A saved question remains in history even if the model fails or you stop the answer.

If a connection drops before confirmation, the client checks the message ID against the conversation and catches up on replies once it confirms the write. Each pending copy is stored separately. A second window waits for the sending window to confirm or check the write before recovering it. Queued messages keep their ID across windows so they are sent only once. Editing a queued message into an empty composer also checks for a draft saved in another window. When the service is unreachable, pending copies stay on hold until history reloads and each check succeeds. Pending copies never send automatically.

When a reply is replaced or deleted, the [message store](../src/lib/chat/store.ts) closes automatic delivery for background reports whose launch receipts disappear. The underlying execution records remain available. A failed regeneration leaves the original reply and its pending reports intact. The chat page waits for the regeneration's service turn to settle and synchronizes the saved history before using it for another request.

In a browser, drafts and queued messages continue to use local storage under `ria.chat.*` keys. The conversation/task panel layout is also stored in local storage. Values from before the RiA rename, under `private-ai.chat.*`, retain their compatibility handling; the panel layout is applied from either key before the first paint. A value already saved under the current layout key wins over the old one.

## Conversation titles

A new conversation can use the first available user text as a placeholder.
After an answer, [automatic naming](../src/lib/chat/conversation-title.ts)
asks the internal model for a title of up to 36 characters in the user's language.
It uses up to eight recent messages, about 1,800 characters in total, so a later
request can give meaning to a greeting. Naming runs independently of the reply.
An empty, invalid or failed response leaves the placeholder in place for another
turn. RiA reserves each attempt in storage before calling the model. The limit
of three attempts survives a restart. [Naming tests](../tests/server/conversation-title.test.ts)
cover the limit and a manual rename while the model is working.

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

Choose **Stop** or press **Esc** in the composer with its menus closed. The request targets the answer you were viewing, even if a later turn starts before it arrives. If stopping fails, RiA stays connected to the answer so you can check its state.

- A stop before submission can prevent the message from being saved. A question already saved stays in history. Any saved partial reply is marked interrupted. Stopping a regeneration leaves the original answer in place.
- The service keeps confirmed tool results in a saved partial reply even if the window had yet to receive them. A dispatched operation with no confirmed result can have an unknown outcome. Check [execution history](execution-history.md) before trying again. A retry or regeneration that repeats a matching controlled operation can require a new approval.
- Pending steering instructions expire. **Queued follow-ups stay in the queue** and can start when the conversation is ready. Remove any you no longer want.
- Stopping before an approval continuation starts can leave the decision open. Check the approval and any operations already started before proceeding. Stopping cannot reverse completed changes or charges.

Quitting RiA ends the local service. After a restart, check the last saved reply and [execution records](execution-history.md) for interrupted work. Use **Continue this execution** when offered, or explain what still needs doing in a new message. RiA does not automatically replay an interrupted operation.

## Keyboard and copying

- User bubbles omit the role header. Edit and delete controls appear just below
  the bottom right corner on hover or keyboard focus, without changing bubble
  size. Touch devices keep these controls visible.
- **Enter** sends a message, queues a follow-up or answers a pending question [depending on the turn](#changing-a-task-while-it-runs). **Shift+Enter** adds a line. Pressing Enter to confirm input-method composition does not send.
- A draft image thumbnail opens the shared media viewer. Closing it returns focus to the thumbnail and preserves the draft.
- **Escape** closes the context menu or a delete confirmation. In the composer with those closed, it stops a running turn.
- Right-click, press the menu key, or press **Shift+F10** in the composer to open its editing menu. It opens by the pointer or caret and adjusts near the window edges. Switching conversations starts a fresh undo history for the draft editor. Paste replaces selected text or inserts at the caret. When the clipboard carries both files and plain text, the files attach and the text goes into the draft.
- In a message body or code block, the context menu copies the selection or selects that body or code block. Scrolling the chat dismisses the menu. Pressing **Escape** after opening it on an image restores the selection you had before opening it. **Copy image** puts the picture on the system clipboard. Copying a selection with text and pictures supplies rich HTML and plain text, with tabs between table cells. Pasting that selection into RiA inserts the text in the draft and adds the embedded images as attachments. If the images exceed paste limits, the text is kept and RiA reports why the images could not be attached.
- The **Copy this answer** icon copies the answer as Markdown. To include earlier output, right-click the answer or focus the message body and press **Shift+F10**, then choose **Copy full reply**. Earlier output can stay collapsed. Neither action includes reasoning or tool records. If RiA cannot separate the answer reliably, the icon copies all the reply text and the extra menu item is omitted. Each code block has its own **Copy** control. Text stays selectable when the clipboard is unavailable.
- **Code.** RiA highlights supported languages as they stream. Long code blocks stay readable and copyable as plain text while they grow, then receive highlighting when they settle. Code without a language stays plain. Formula examples inside code keep their original delimiters.
- **Formulas.** RiA uses KaTeX to typeset `$…$` and `\(…\)` inline. Both `$$…$$` and `\[…\]` give a formula its own line. Wide formulas scroll horizontally within the answer. Paired delimiters work for numbers too, so `$0$` and `$00101$` retain their digits. Amounts like `$5 and $10` stay plain text. When prices and formulas are hard to distinguish, write `\$` for a literal dollar sign and `\(…\)` for inline math.
- **Copying formulas.** Selecting a complete formula copies its TeX source once, with `$…$` for inline math or `$$…$$` for a display. Selecting part of a formula copies the selected characters. The answer’s **Copy** control keeps the original Markdown, including the original delimiters.
- **Diagrams.** RiA draws a ```` ```mermaid ```` block in Mermaid’s strict mode using the current theme. Choose **Source** to read or copy the diagram definition. Selecting, focusing or scrolling the source horizontally while it streams keeps the source open when drawing finishes. Choose **Diagram** when you are ready. If parsing fails, RiA shows the source and Mermaid’s error message.

These libraries load on demand. Formulas and diagrams wait until the block is complete. The Markdown sanitiser runs before KaTeX, which leaves HTML-producing commands disabled.

## Following the scroll

Sending a short message keeps the viewport in place when the message is already fully visible. Otherwise, RiA scrolls to show it. For a long message, RiA keeps the opening in view so you can read from the beginning. Manual scrolling can interrupt the movement. Reduced motion makes the positioning immediate.

Queuing a follow-up does not scroll back to your last manual send. If RiA refuses a message before scrolling starts, it restores the draft and keeps your place.

The transcript follows incoming content while the reader is at the bottom. Scrolling up preserves the reading position. **Jump to latest** appears when new output reaches below the viewport. A pending media-generation indicator keeps the button hidden until a result arrives. The button scrolls smoothly to the latest output, including during a streamed reply. Manual scrolling can interrupt the trip. Reduced motion goes directly to the bottom, and arriving at the bottom resumes following.

## Summary invalidation

The [message store](../src/lib/chat/store.ts) updates summary coverage in the same transaction as the history change.

| Change | Effect on the saved summary |
| --- | --- |
| Append a message | Keep the summary and history revision. |
| Edit or delete a message, or commit a regeneration | Clear the summary and advance the revision. Regeneration first checks that the affected history still matches the snapshot it used. |
| Save the continuation of an existing reply after approval | Advance the revision. Keep a summary ending before the reply, or one that only covers tool work within a turn. Otherwise clear it. |

[Summary writes](context-management.md#saving-a-summary) check the revision so a slow result cannot restore obsolete decisions. Older-turn summaries use bounded records from storage. A record can show whether a tool was approved while omitting the approval ID, reasoning and attachment bytes. If a named boundary message is missing, RiA ignores that summary and can use excerpts. A summary covering whole messages has a marker in the transcript that opens the summary.

Check [history integrity](../tests/server/history-integrity.test.ts) for concurrent edits and [message persistence](../tests/server/chat-message-persistence.test.ts) for rollback, identity and approval continuations.

The additive migration drops earlier unverifiable summaries while preserving all
original messages. Desktop startup snapshots existing data before this migration.
Versioned summaries survive portable restore with remapped message identities;
legacy or inconsistent summary evidence is discarded and can be recomputed later.
