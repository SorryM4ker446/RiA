# Media library

Open **Media library** in the conversation sidebar, or follow its link from **Settings → Storage**. The browser and Electron use the same `/media` page and private media APIs. The library shows stored uploaded images and generated images/videos.

## Browse and inspect

Filter by media type, upload/generation origin, or reference state. Results load newest first in pages of 24; **Load more assets** fetches another page. Image thumbnails load lazily. Video files load only when their details are opened, with native playback controls. Missing files or unsupported codecs show a preview error; downloading does not require successful preview decoding.

Details include file size, MIME type, creation time, model, prompt, recorded generation parameters, source conversation and reference counts. Up to ten message references and ten dependent results are shown, with full counts. **Restore and open conversation** explicitly unarchives an archived conversation; opening an active conversation does not change its state.

**Download original** checks authorization with HEAD and then streams the original file through the browser/Electron download manager. It does not load an entire video into JavaScript memory. The filename uses the asset UUID and recognized extension. A downloaded file is an unencrypted copy outside the app's authorization boundary; store it privately.

## Pictures made in chat

In chat, `generateImage` uses the default image model from **Settings → Models**. Earlier uploads, chat-generated pictures and image-mode results have stable media IDs. To inspect an earlier picture, a model with image input and tools can read the saved pixels on demand, including after context compaction. With a model that accepts images, right-click a saved picture and choose **Attach to composer** to add its existing media reference to your draft. This also works with vision models without tools.

The chat model selects the reference IDs before approval or generation, using attachment order, filenames, visual descriptions and earlier conversation images. It follows the user's exclusions and can combine current attachments with earlier images from the same conversation. It can read saved pixels when it needs to identify an earlier picture. If several pictures could match, the model asks the user to identify the target.

The app checks selected references against the pictures available at that point in the conversation, including after compression or when regenerating an answer. A standalone image request can start fresh in a conversation with older pictures. If the target remains unclear, the chat model asks which picture to use. New calls declare whether they create an image from text or edit an existing one. An edit without references, with missing or oversized references, or without a compatible image model stops before a paid generation attempt. A refused preflight ends that call even if the settings change. The approval displays the bound references. A resumed call rechecks those same IDs and uses them for the image provider, any reference-capable fallback and the saved recipe.

RiA stores the result as a generated image with the conversation as its source. Its picture card appears between the text written before and after generation. Reloading the conversation preserves that order. Saving the answer protects the picture from cleanup. If you delete an unused picture while an answer is still being written, RiA can still save the answer and the remaining references.

The chat model receives a media ID and generation status. If the active model accepts images and RiA can read the result, it also receives the pixels for that turn. Text-only results and earlier generation records say when visual inspection is unavailable. Chat, image mode and library regeneration record provider-reported image charges under the `media` source when OpenRouter returns a cost.

For an edit based on a local file that RiA has read, name the original in your request. Use the full path if more than one file has that name. RiA checks the recorded file version and access before using its pixels. If the file changed or access was withdrawn, select or read the original again. The generated picture is saved in the library. A result made with a local file reference has no reusable generation recipe.

A picture requested by an [automatic task](tasks.md#background-task-rules) stays subject to background spending limits when you approve it. With a money limit set, each generation attempt needs a price and enough remaining allowance. A failed primary attempt can leave too little allowance for a fallback.

Without the finished image's pixels, the chat model can confirm generation and explain
the intended design or what to check. Inspecting the actual result requires the image itself.

The model currently answering the turn determines whether the tool returns image pixels, including after chat model fallback. Chat, image mode and library image regeneration share one quota. The default is 12 requests per 60 seconds, adjustable under **Settings → Models → Model call limits**.

Each picture costs money, so the call follows the conversation's approval rule with its own test. Under full access it runs. Under Ask, Accept edits and Auto, the reviewer model (the internal sub-agent model, else the chat model) reads the user's own messages and lets the call run only when its proposed operation matches the user's latest request for a picture to be made or changed. Each paid call receives its own verdict, even if the prompt repeats. A picture the model decides on by itself, an unreadable verdict or a review that fails or times out waits for the user's approval. The approval card shows the description, the bound reference pictures, the aspect ratio and a cost note. Stopping the turn stops the generation. A picture already returned by the provider may remain in the library as an unreferenced file until the normal cleanup.

Without a default image model, or with no key for its provider, the tool is not offered and the system prompt tells the model why. Sub-agents are not given the tool. The image mode stays for prompts that are already written; while the image mode holds text that reads as a question, the composer says that the image mode draws text rather than answering it and offers to switch back to chat.

## Generate again

For pictures and videos made from text or stored media, RiA saves a versioned recipe with the provider, model, prompt and reference images in order. The recipe includes the requested aspect ratio when supplied and any video duration or frame rate requested. Each request produces one result. The chat UI supplies `chatId` to record the source. Deleting the source conversation clears that link and leaves the file and recipe in the library.

The library itself no longer offers regeneration: the detail's ⋯ menu has **Show in File Explorer** instead (below), and regeneration stays an API (`POST /api/media/:id/regenerate`). It requires explicit confirmation and reuses the stored recipe through the normal image/video generation service, including its input validation, configuration checks and quota. A successful request creates a separate file in the library. It does not replace the original file, alter chat history or append a chat message. Failed requests retain the original resource and references.

## Viewing and finding a file

A click on a conversation picture or its **View larger** button opens RiA's image viewer. In media detail, double-click the picture or use **View larger**. The viewer fits the picture in proportion. Zoom with the toolbar, `+` / `-`, or the mouse wheel over the image area. Wheel zoom follows the pointer as space permits. Use `1` for actual size and `0` to fit again. Drag or use arrow keys to move a picture larger than the window. Esc and the close button restore focus to **View larger**. The viewer opened from a conversation links to the asset's media detail (`/media?asset=<id>`).

The image generation mode also offers **Continue editing** below a picture. It adds the picture to the draft so it can be sent with a new image prompt.

The full prompt is shown only in the media detail, where it can be copied; pictures in conversations and the library's cards no longer show it on hover.

**Show in File Explorer** selects the asset's own file. The service resolves the path from the asset id with the same checks a read makes (`POST /api/media/:id/locate`: inside the media folder, the file itself, not a link, the recorded size) and returns `{ data: { absolutePath } }`, or `404` when the file is gone; the desktop app only shows what it is handed (`revealPath`). Outside the desktop app the action says it needs the desktop app.

The recipe records application request parameters, not a provider's effective output settings. Unspecified defaults and remote model behavior can change. The installed OpenRouter video adapter does not forward the SDK's `fps` option, so a saved requested FPS is not a guarantee about the actual video's frame rate. Reusing a recipe does not promise identical output. There is no fallback model substitution.

Uploaded files and older generated assets without complete recipes remain browsable, downloadable and safely deletable, but cannot be regenerated. Recipes are not reconstructed from old descriptions. An unavailable original model or missing input metadata prevents regeneration; missing input bytes fail before the provider call. Legacy inline media enters the library only after opening its conversation triggers the existing migration.

If you switch conversations while an image or video is being made, its result belongs to the conversation that started it. When a save response is lost, RiA checks for the saved prompt or result before treating the write as failed. Check the original conversation and refresh the library before retrying a generation. A second request can produce another file and another charge.

If an unused input is deleted during generation, RiA cannot save an output that depends on it. A completed file can remain on disk until the normal cleanup grace period expires.

## Retention and cleanup

**Delete asset** requires confirmation and permanently deletes only an asset with no message or generation-input references. Referenced resources show their links and cannot be deleted. Removing messages or source conversations does not automatically remove files. Generated outputs retain their inputs for future regeneration; deleting those outputs releases their inputs with a fresh 24-hour cleanup grace period.

**Disk usage and cleanup** shows managed-file usage, reference counts and eligible files. Bulk cleanup requires confirmation and leaves recent files and referenced inputs in place. After cleanup, RiA refreshes the current filter and checks whether the open asset still exists. If the response is lost, RiA checks the library without repeating the cleanup. A confirmed deletion stays removed even if the list refresh fails. See [Media storage](media-storage.md#deletion-and-cleanup) for the grace period and backups.

## API

| Request | Contract |
| --- | --- |
| `GET /api/media/library` | `{ data, pageInfo: { nextCursor, hasMore } }`; `type=all/image/video`, `kind=all/attachment/generated-image/generated-video`, `usage=all/referenced/unused`, `limit=1..100` (default 24), optional `cursor` |
| `GET /api/media/:id/details` | `{ data }` with safe file metadata, recipe or null, source/associated conversations, message and generation reference counts, dependent result IDs and `regenerationUnavailable` reason or null |
| `POST /api/media/:id/regenerate` | Strict JSON `{ "confirm": true }`, at most 16 KiB; HTTP 201 `{ modelId, asset }` on success |
| `POST /api/media/:id/locate` | No body; `{ data: { absolutePath } }` for the asset's own file after the checks a read makes, `404` when it is missing |

Cursors are scoped to the exact filters. Unknown or duplicate query parameters, malformed cursors and invalid limits return 400. Lists/details do not expose filesystem paths or configuration secrets. Asset URLs still require the local access credential. Unknown asset IDs return 404; a missing credential, origin checks and quotas use the [standard API error contract](api-security.md).

Regeneration attempts have a user quota of six per minute. Once a valid recipe is resolved, calls also consume the existing shared image quota (six per minute) or video quota (three per minute). Moving between chat generation and library regeneration does not bypass those quotas. Existing attachment/output size limits and desktop Cookie/Host checks remain unchanged.

No configuration variable or external service is required for browsing, downloading or cleanup. Regeneration uses the existing configured OpenRouter key. SQL migrations add nullable recipe/source metadata and input-reference links without rewriting old media; desktop upgrades use the existing database backup procedure. That backup still excludes media files.
