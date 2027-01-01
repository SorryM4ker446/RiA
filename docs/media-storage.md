# Media storage and migration

## Storage layout

RiA keeps generated images, historical videos and uploaded attachments in private file storage. SQLite holds asset metadata, generation recipes, source conversations, message references and generation-input references, not embedded image/video bytes. Generation recipes contain prompts and input identifiers, so database backups also contain that private content.

- Local browser development: `.desktop-data/dev/media/` next to `app.db`.
- Installed desktop: `%APPDATA%/RiA/data/media/`.
- Isolated tests: their own temporary database and media directories.
- Local Web overrides: set `MEDIA_DIRECTORY` to an absolute private directory. Without it, an absolute `file:` SQLite database URL is required. There is no working-directory fallback for new media.

Media is part of the data: the files live in `media/` inside the data folder and move with it when the data is moved under **Settings → Storage**. The settings show no separate media location; `MEDIA_DIRECTORY` points elsewhere only in development and tests. Changing the installation directory or rebuilding `.desktop-runtime` does not move this storage. Media files are placed in a hashed workspace directory with server-generated UUID filenames. Client filenames and relative paths are never used to choose a filesystem destination.

To copy the media and its references together, **quit RiA and copy the whole [data folder](data-location.md#what-lives-where)**. Automatic pre-migration database backups omit media files. A [portable workspace archive](workspace-backups.md) includes the managed media and generation recipes. Keep original project files used for local image edits separately.

## API contract

All media APIs require the local access credential. Desktop requests additionally pass the existing Host and desktop-cookie checks.

| Endpoint | Behavior |
| --- | --- |
| `POST /api/media/upload` | Multipart `files` fields; returns `{ data: [{ assetId, relativePath, mediaType, byteSize, url, filename }] }` |
| `GET /api/media/:id` | Private binary response; supports single byte ranges and `?download=1` |
| `HEAD /api/media/:id` | Same authorization and file checks, headers only |
| `DELETE /api/media/:id` | Explicit permanent removal of an unreferenced asset; referenced assets return 409 |
| `GET /api/media` | Storage counts, actual managed-file bytes, and cleanup eligibility |
| `GET /api/media/library` | Filtered, cursor-paginated metadata for stored images and videos |
| `GET /api/media/:id/details` | Resource metadata, source conversations, references and stored generation parameters |
| `POST /api/media/:id/regenerate` | Requires `{ "confirm": true }`; returns HTTP 201 with `{ modelId, modelProvider, asset }` for a new image. Historical videos return HTTP 409 |
| `POST /api/media/cleanup` | Reclaims expired unreferenced assets and recognized orphan files |

Responses carry no `Content-Length`: from Next.js 16.4.5 the framework removes `Content-Length`, `Content-Encoding` and `Transfer-Encoding` from route responses, so files are sent chunked. A file's size is in its metadata (`byteSize`) and, for a range, in `Content-Range`; a download in progress shows no total size. The same applies to backup and document downloads.

`POST /api/image` requires a prompt, local `inputImages` or both. The OpenAI image adapter requires a nonempty prompt even for edits. Reference uploaded or generated assets by `/api/media/:id`. An optional `model` (`{ providerId, modelId }`) must be in **My models**. The [request schema](../src/lib/media/request-schemas.ts) accepts an optional `aspectRatio` such as `"16:9"`, subject to the selected adapter's limits. The response contains `{ modelId, modelProvider, asset }` with the same asset fields as uploads.

[Direct OpenAI](model-catalog.md#direct-openai-images-and-embeddings) also accepts `quality`, `outputFormat` and `maskIndex`. The first image is the edit target. The mask counts toward the four-image limit. Its zero-based index must identify a later reference. Setting any of these three options disables automatic fallback. The [recipe](../src/lib/media/generation-recipe.ts) preserves the options and reference order.

The chat UI passes the active `chatId` to record the generation source. External image clients may omit it. The server resolves private media locally before a model request. Current attachments and explicitly selected pictures can supply image bytes. Earlier image references cover uploads, chat tool results and image-mode answers. Reading a saved message returns its image references, and `readConversationHistory` with `imageIds` requests the corresponding pixels in the current conversation. Older documents can still supply extracted text. The request has a combined document-text limit of 100,000 characters, and oversized current documents produce an explicit error. [Pictures made in chat](media-library.md#pictures-made-in-chat)

In chat, the assistant can also use a named local image that was read in the current conversation. RiA rechecks its version and access before generation. These local references and stored media share the four-image, 20 MiB limit. When a local reference is used, RiA saves the output without a replayable recipe. The upload and generation APIs still take stored media URLs.

## PDF and Word in chat

In chat mode, use the paperclip or drag files into the composer to attach PDF and Word (`.docx`) files alongside images. Uploading parses all selected documents with the existing isolated document parser before storing any file in that batch. The composer displays a compact document card, a processing indicator and individual removal actions. Drafts retain uploaded references across reloads; sent messages offer original-file downloads and retain their references across restarts and portable backup/restore.

Sending resolves each reference under the local workspace credential and parses the original immutable bytes again. Only the extracted text is sent to the configured chat provider, labelled as reference material inside the user message. The database retains the original file reference, not a client-supplied copy of the extracted text. Documents work with text-only chat models; mixed image/document requests still require image input support for the images. Word table structure and PDF page labels use the existing parser. File selection alone does not call the model.

Chat attachment upload does **not** create knowledge documents, chunks, embeddings or memories. To add a file to the knowledge library, import it there explicitly. Document assets share existing message-reference protection, orphan cleanup and backup handling; they are downloaded from chat rather than listed in the image/video media library. Unsent, unreferenced uploads remain subject to the existing 24-hour cleanup grace period, so an abandoned draft may require reattachment after cleanup.

Legacy `.doc`, encrypted documents and PDFs without searchable text are unsupported. Convert `.doc` to `.docx`; run OCR on scanned PDFs first. Image generation accepts only image references. Switching generation mode while a document is attached requires removing the document or returning to chat before sending.

## Limits and checks

- Chat attachments: PNG, JPEG, WebP, GIF, PDF and Word (`.docx`); no SVG or legacy `.doc`. Generation reference inputs remain image-only.
- A chat message accepts up to 6 attachments and 24 MiB combined. New uploads have an 8 MiB per-file limit. Reused generated images retain their asset references and have a 20 MiB per-file limit.
- Historical materialization has its own allowance of 8 files and 32 MiB. Image selection deduplicates media IDs and gives current attachments priority. Encoded picture data has a 44 MiB combined planning ceiling and uses the model's context budget. The model receives an explicit receipt for images that could not fit or be read.
- Image generation accepts up to 4 references and 20 MiB combined.
- Multipart requests have a 25 MiB limit including framing. Generation and message-write JSON have a 2 MiB limit. Chat JSON permits complete terminal scripts, approvals and history, with attachment count and file-size checks.
- [Image validation](../src/lib/models/providers/image-bytes.ts) decodes provider inputs and results within 20 MiB per image. OpenRouter allows up to 25 million pixels across all frames. The [OpenAI image adapter](../src/lib/models/providers/openai-media.ts), also used by compatible gateways, requires a single frame of at most 16,777,216 pixels.
- Historical videos can be up to 100 MiB. Supported video containers are MP4/QuickTime with an `ftyp` header and WebM with an EBML header.
- MIME types must match recognized file signatures. This is not a malware scan or complete media-decoder validation.
- Document MIME types must agree with their filename extension and parse successfully. Missing or `application/octet-stream` hints are normalised by extension and checked against the bytes. The [document parser](document-knowledge.md#bounds-and-supported-content) accepts up to 1,000 PDF pages. Chat additionally limits the combined extracted text to 100,000 characters.
- Size checks read the request stream incrementally; omitting or lying about `Content-Length` does not bypass the limit.
- Asset lookups resolve managed files before reading them. Managed paths are checked against server-generated names, and symlinks/junctions at the media root, owner directory, or file are rejected.
- Responses use private/no-store caching, `nosniff`, and a restrictive content security policy. Video range requests return 206 or 416 as appropriate.

Single-process quotas and browser Origin checks are active; see [API security](api-security.md). This file-backed service targets the single local instance the desktop application runs; RiA is a desktop application only and has no web deployment.

## Existing messages

Loading conversation history or an individual message attempts to migrate legacy Base64 images and image attachments. It writes the file first, then atomically changes the message and its references. Concurrent readers cannot overwrite a newer message. If import fails (invalid data, oversized file, missing source, disk failure), the original message is retained for compatible reading or recovery. An interrupted import can leave an orphan file, reclaimable only after the grace period.

Legacy `/generated-videos/<timestamp>-<uuid>.<extension>` references can be imported while the original file still exists. By default the importer reads the runtime's old `public/generated-videos` directory; `LEGACY_VIDEO_DIRECTORY` can point to a private backup of that directory. It never downloads arbitrary legacy URLs and does not delete the original source file. Raw `/generated-videos/` HTTP access is blocked in both Web and desktop modes.

Before rebuilding an old standalone runtime that contains generated videos, back up those files outside `.desktop-runtime`, configure `LEGACY_VIDEO_DIRECTORY` to that location, and move the old runtime copies out only after confirming the backup. The build refuses to erase a nonempty legacy video directory. Public generated videos are excluded from new desktop runtime copies. Files already lost during a previous upgrade cannot be recovered by this migration.

Runtime-only filesystem access is excluded from Turbopack file tracing. Preparation fails before replacing an existing runtime if standalone output contains development data, another runtime, repository history, or old packages. Runtime/package verification also rejects these directories and publicly served generated videos.

## Deletion and cleanup

Deleting a message, replacing its media, regenerating later history, or deleting a conversation releases only the corresponding references. Shared assets remain available to other messages. The last-use timestamp is updated when references change, so a just-detached old asset receives a fresh 24-hour grace period.

Stored generation recipes also protect their reference images. An input cannot be deleted or reclaimed while a saved generation recipe depends on it, even if no message references it. Removing an output releases only its dependencies and refreshes the inputs' grace period. Deleting a source conversation clears its source pointer without deleting the generated files. Reference counts and cleanup eligibility include both message and generation references.

The storage page and media library require confirmation before reclaiming eligible files. Cleanup does not remove referenced assets, recent uploads/generations, or unrecognized files. Failed deletions retain a tombstone and can be retried. There is no automatic background cleanup. The explicit asset DELETE endpoint does not wait for the grace period, but still refuses to delete a referenced asset.

Deleted files cannot be restored without a backup. **Backup & restore** creates portable workspace archives containing business data and managed media, with a safety backup before confirmed restore. It also cleans expired backup archives automatically; media cleanup itself still requires confirmation. See [Workspace backups](workspace-backups.md) for archive limits, legacy-video migration requirements and rollback behavior. For a complete installation snapshot or larger datasets, quit RiA and copy the whole data folder.
