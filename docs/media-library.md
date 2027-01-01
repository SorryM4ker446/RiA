# Media library

Open **Media library** in the conversation sidebar, or follow its link from **Settings → Storage**. The browser and Electron use the same `/media` page and private media APIs. The library shows uploaded images, generated images and historical videos.

## Browse and inspect

Filter by media type, upload/generation origin, or reference state. Results load newest first in pages of 24; **Load more assets** fetches another page. Image thumbnails load lazily. Video files load only when their details are opened, with native playback controls. Missing files or unsupported codecs show a preview error; downloading does not require successful preview decoding.

Details include file size, MIME type, creation time, model, prompt, recorded generation parameters, source conversation and reference counts. Up to ten message references and ten dependent results are shown, with full counts. **Restore and open conversation** explicitly unarchives an archived conversation; opening an active conversation does not change its state.

**Download original** checks authorization with HEAD and then streams the original file through the browser/Electron download manager. It does not load an entire video into JavaScript memory. The filename uses the asset UUID and recognized extension. A downloaded file is an unencrypted copy outside the app's authorization boundary; store it privately.

## Pictures made in chat

In chat, `generateImage` uses the default image model from **Settings → Models** and can use a [compatible fallback](model-usage.md#optional-fallback). Earlier uploads, chat-generated pictures and image-mode results have stable media IDs. A model that supports tools and pictures in tool results can request saved pixels, including after context compaction. Models that accept pictures only in user messages can still inspect them. Right-click a saved picture and choose **Attach to composer** to add its existing media reference to your draft.

The chat model uses attachment order, filenames, descriptions and earlier conversation images to select references. It can combine current attachments with earlier images, request saved pixels and ask you to identify an ambiguous target.

The app checks selected references against the pictures available at that point in the conversation, including after compression or when regenerating an answer. A standalone image request can start fresh in a conversation with older pictures. New calls declare whether they create an image from text or edit an existing one. An edit without references, with missing or oversized references, or without a compatible image model stops before a paid generation attempt. A refused preflight ends that call even if the settings change. The approval displays the bound references. A resumed call rechecks those same IDs and uses them for the image provider, any reference-capable fallback and the saved recipe.

RiA stores the result as a generated image with the conversation as its source. Its picture card appears between the text written before and after generation. Reloading the conversation preserves that order. Saving the answer protects the picture from cleanup. If you delete an unused picture while an answer is still being written, RiA can still save the answer and the remaining references.

The chat model receives a media ID and generation status. [Step preparation](../src/lib/chat/step-images.ts) can also attach the pixels if the model answering that step accepts pictures in tool results, the image is available in the conversation and it fits the remaining media budget. This check follows the answering model after a chat fallback. A generation receipt alone cannot establish what the picture looks like.

For an edit based on a local file that RiA has read, name the original in your request. Use the full path if more than one file has that name. RiA checks the recorded file version and access before using its pixels. If the file changed or access was withdrawn, select or read the original again. The generated picture is saved in the library. A result made with a local file reference has no reusable generation recipe.

A picture requested by an [automatic task](tasks.md#background-task-rules) stays subject to background spending limits when you approve it. With a money limit set, each generation attempt needs a price and enough remaining allowance. A failed primary attempt can leave too little allowance for a fallback.

Chat, image mode and library regeneration record generation attempts under the `media` source. They share the [image request limit](model-usage.md#call-attribution-and-admission) with image verification and connection samples. The default is 12 requests per 60 seconds, adjustable under **Settings → Models → Model call limits**.

Picture generation can incur charges. Under **Full access**, a new request normally runs directly. Under **Ask**, **Accept edits** and **Auto**, the [reviewer](terminal-tools.md#auto) checks whether the proposed generation or edit matches your latest request. An unclear request, failed review or timeout leaves the decision to you. The approval card shows the description, bound references, aspect ratio and cost note.

A [possible repeat](tool-trigger-unified-pipeline.md#repeating-an-action) can require confirmation under any rule. Stopping a turn cancels the local request. A provider may already have charged for it, and a saved image can remain unreferenced until normal cleanup.

RiA withholds the tool if the default image model is missing, its key is unavailable or the provider has explicitly denied access. See [how to verify access](model-usage.md#after-changing-an-api-key). Sub-agents are not given the tool. When an image prompt reads as a question, the composer offers to switch back to chat.

## Generate again

For images made from text or stored media, RiA saves a [versioned recipe](../src/lib/media/generation-recipe.ts) with the provider and model that produced the result, prompt, ordered reference images and optional aspect ratio. Direct OpenAI requests can also record quality, output format and the mask's position among the references. Each request produces one result. The chat UI supplies `chatId` to record the source. Deleting the source conversation clears that link and leaves the file and recipe in the library.

Only the [regeneration API](../src/app/api/media/%5Bid%5D/regenerate/route.ts) can reuse a recipe. It requires confirmation and applies the current input, access and quota checks to the original provider and model. Recipes predating provider IDs use OpenRouter. Regeneration never switches to a fallback. Success adds a separate file to the library, leaving the original and chat history unchanged. Failed requests retain the original resource and references.

The recipe records the requested parameters. Unspecified defaults and remote model behavior can change, so reusing a recipe does not promise identical output. Historical videos retain any requested duration and frame rate. Their actual playback properties may differ.

Uploaded files and older generated assets without complete recipes remain browsable, downloadable and safely deletable, but cannot be regenerated. Recipes are not reconstructed from old descriptions. An unavailable original model or missing input metadata prevents regeneration. Missing input bytes fail before the provider call. Legacy inline media enters the library only after opening its conversation triggers the existing migration.

## Viewing and finding a file

A click on a conversation picture or its **View larger** button opens RiA's image viewer. In media detail, double-click the picture or use **View larger**. The viewer fits the picture in proportion. Zoom with the toolbar, `+` / `-`, or the mouse wheel over the image area. Wheel zoom follows the pointer as space permits. Use `1` for actual size and `0` to fit again. Drag or use arrow keys to move a picture larger than the window. Esc and the close button restore focus to **View larger**. The viewer opened from a conversation links to the asset's media detail (`/media?asset=<id>`).

The image generation mode also offers **Continue editing** below a picture. It adds the picture to the draft so it can be sent with a new image prompt.

The full prompt is shown only in the media detail, where it can be copied; pictures in conversations and the library's cards no longer show it on hover.

**Show in File Explorer** selects the asset's own file. The service resolves the path from the asset id with the same checks a read makes (`POST /api/media/:id/locate`: inside the media folder, the file itself, not a link, the recorded size) and returns `{ data: { absolutePath } }`, or `404` when the file is gone; the desktop app only shows what it is handed (`revealPath`). Outside the desktop app the action says it needs the desktop app.

If you switch conversations while an image is being made, its result belongs to the conversation that started it. When a save response is lost, RiA checks for the saved prompt or result before treating the write as failed. Check the original conversation and refresh the library before retrying a generation. A second request can produce another file and another charge.

If an unused input is deleted during generation, RiA cannot save an output that depends on it. A completed file can remain on disk until the normal cleanup grace period expires.

## Retention and cleanup

**Delete asset** requires confirmation and permanently deletes only an asset with no message or generation-input references. Referenced resources show their links and cannot be deleted. Removing messages or source conversations does not automatically remove files. Generated images and historical videos protect their reference images. Deleting the last dependent result starts a fresh 24-hour cleanup grace period for those inputs.

**Disk usage and cleanup** shows managed-file usage, reference counts and eligible files. Bulk cleanup requires confirmation and leaves recent files and referenced inputs in place. After cleanup, RiA refreshes the current filter and checks whether the open asset still exists. If the response is lost, RiA checks the library without repeating the cleanup. A confirmed deletion stays removed even if the list refresh fails. See [Media storage](media-storage.md#deletion-and-cleanup) for the grace period and backups.

## API

| Request | Contract |
| --- | --- |
| `GET /api/media/library` | `{ data, pageInfo: { nextCursor, hasMore } }`; `type=all/image/video`, `kind=all/attachment/generated-image/generated-video`, `usage=all/referenced/unused`, `limit=1..100` (default 24), optional `cursor` |
| `GET /api/media/:id/details` | `{ data }` with safe file metadata, recipe or null, source/associated conversations, message and generation reference counts, dependent result IDs and `regenerationUnavailable` reason or null. Optional `regenerationFix` points to `apiKeys` or `models` for access issues. |
| `POST /api/media/:id/regenerate` | Strict JSON `{ "confirm": true }`, at most 16 KiB; HTTP 201 `{ modelId, modelProvider, asset }` for images, HTTP 409 for videos |
| `POST /api/media/:id/locate` | No body; `{ data: { absolutePath } }` for the asset's own file after the checks a read makes, `404` when it is missing |

Cursors are scoped to the exact filters. Unknown or duplicate query parameters, malformed cursors and invalid limits return 400. Lists/details do not expose filesystem paths or configuration secrets. Asset URLs still require the local access credential. Unknown asset IDs return 404; a missing credential, origin checks and quotas use the [standard API error contract](api-security.md).

Historical videos remain available through the **Video** filter and in their original conversations. Playback and downloads require no model key. Video regeneration is unavailable even with a complete recipe. A rejected request leaves image quotas and billing unchanged.

No model key or external service is required for browsing, downloading or cleanup. SQL migrations add nullable recipe and source metadata and input-reference links without rewriting old media. The [database backup made during upgrades](workspace-upgrade.md#recovering-from-a-failed-upgrade) excludes media files.
