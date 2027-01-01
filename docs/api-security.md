# API contracts and local security

The application targets one local Next.js service process with SQLite and private media files. These controls are shared by browser and Electron requests. They are not a public, multi-instance deployment design.

## Errors and request processing

Business handlers generally return JSON errors with `Cache-Control: no-store`. A failed `If-Match` on a [notice](local-api.md#tasks-and-notifications) returns an empty `412` response. A typical validation error has this shape.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request body",
    "details": {}
  }
}
```

| Code | HTTP status | Meaning |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | Malformed JSON, invalid fields, unsupported model or invalid media reference |
| `UNAUTHORIZED` | 401 | Missing or invalid local access credential |
| `FORBIDDEN` | 403 | Host, desktop Cookie or browser origin check failed |
| `NOT_FOUND` | 404 | Missing resource |
| `CONFLICT` | 409 | Duplicate identifier, stale tool approval, concurrent edit or referenced media |
| `PAYLOAD_TOO_LARGE` | 413 | Request bytes, extracted document or conversation export limits exceeded |
| `CONTEXT_LIMIT` | 413 | Required input cannot fit the [model request budget](context-management.md#request-budgets) |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | A JSON or multipart endpoint received the wrong Content-Type |
| `RANGE_NOT_SATISFIABLE` | 416 | Invalid media byte range; includes Content-Range |
| `RATE_LIMITED` | 429 | Local quota exhausted; includes Retry-After and details.retryAfterSeconds |
| `BACKGROUND_LIMIT` | 429 | A background call exceeds a configured allowance or its cost cannot be estimated under a spending limit |
| `INTERNAL_ERROR` | 500 | Unexpected application/storage failure, without internal diagnostics |
| `UPSTREAM_FAILED` | 502 | Model or external service failure |
| `CONFIGURATION_ERROR` | 503 | Required service configuration is missing or invalid |
| `SERVICE_UNAVAILABLE` | 503 | SQLite query/connection wait timed out or document parsers are busy |
| `TIMEOUT` | 504 | Upstream operation or document parsing timed out |

Operations check the Host/Origin/desktop boundary and local access credential before reading the request. Most quotas are checked before body reading. Image generation checks its shared quota in the generation service before calling a provider. Library regeneration checks confirmation and the stored image recipe before consuming the same quota. The local entry point authenticates with a one-time handshake code. Health requires a valid desktop Host.

When sending JSON, use `application/json`. The endpoint schema determines valid fields, IDs and defaults. Chat accepts user and assistant history, bounded message parts, uploaded references and supported tool states. Client history cannot set the system prompt. Media generation accepts private uploaded references.

Approval continuation binds a decision to the pending action in the saved reply. The service checks the expected history and claims the decision before execution. A stale or competing decision can return `409`. Reload the current reply before acting again. File access, delegated scope, approval rules and connection revisions are checked where applicable at execution. A request to [steer the current turn](local-api.md#reconnect-steer-or-stop) has its own short-lived target and grants no permission.

Successful API payloads are documented in [Local integration API](local-api.md); conversation exports return attachment bodies instead of a JSON data envelope. AI SDK streams already started with HTTP 200 cannot switch their HTTP status later. Their error chunks carry the same serialized error object; the shared browser parser displays its message and retry/reload guidance. Persistence failures, including regeneration conflicts, are surfaced through that stream. HEAD errors intentionally have no response body. Framework-level routing errors (for example an unknown endpoint or an unsupported HTTP method) are outside the business error contract.

Raw ORM/provider diagnostics are not logged or returned because they can contain query values or upstream request details. Route logs retain the endpoint and normalized error code. Protected layouts and API routes evaluate the local access credential at request time.

## Byte and input limits

The common reader counts actual bytes, including requests without Content-Length, and cancels oversized streams on endpoints with a byte limit. JSON bodies default to 2 MiB and JSON nesting to 32 levels. `POST /api/chat` reads the complete body without a byte limit so terminal scripts, approvals and history are not restricted by request size. It bypasses Next.js Proxy body cloning; the route authenticates through `protectDataOperation` and `requireLocalWorkspace` before reading the body. Content type, JSON shape, nesting, origin and local credential checks still apply. Routes using the empty-body reader, including workspace DELETE requests, accept zero bytes or an empty JSON object within 16 KiB. The [decline endpoint](local-api.md#decline-pending-actions) accepts zero bytes or a decision object within 32 KiB. JSON null is a supplied value. Steering also uses a 32 KiB limit and requires a JSON object.

Chat accepts six attachments and 24 MiB combined, with a 25 MiB multipart envelope and an 8 MiB per-file upload limit. Image-generation references accept up to four images and 20 MiB combined. Signatures, ownership and stored sizes are checked before use. Historical image lookup and chat edits resolve permitted media IDs within the current conversation. Next.js Proxy uses a buffer 1 MiB above the larger of the media (25 MiB) and knowledge-document (33 MiB) envelopes. A browser regression covers oversized chunked uploads. Storage limits remain 20 MiB for generated images and 100 MiB for historical videos. [Media storage](media-storage.md)

## Single-process quotas

Each operation has a fixed window shared by local callers in the same service process. A new window or cookie does not reset a bucket. The limits below follow the [service policies](../src/lib/server/rate-limit.ts). Provider limits, [model call limits](model-usage.md) and file permissions apply separately.

| Operation | Fixed window |
| --- | --- |
| Chat | 30 requests / minute |
| Manual tool execution (calls the model makes during a turn are not counted) | 30 attempts / minute |
| Reply checkpoint requests, including status | 600 requests / minute |
| Checkpoint actions other than status and terminal file recovery, shared | 30 attempts / minute |
| Extension and plugin configuration, activation, deletion and detection, shared | 30 attempts / minute |
| MCP Registry and Skill marketplace lookups | 30 attempts / minute for each service |
| Directory grants and folder reveal | 10 attempts / minute |
| Assistant template changes | 30 attempts / minute |
| Task changes, manual runs and stops | 30 attempts / minute |
| Document export and layout preview, shared | 20 attempts / minute |
| [Image requests](../src/lib/media/image-attempt.ts) from chat, image mode, library regeneration, connection samples and model verification | 12 requests / 60 seconds by default, adjustable under **Settings → Models → Model call limits** |
| Attachment upload | 120 requests / minute |
| Document import, reindex, edits and OCR retry, shared | 60 attempts / minute |
| Document preview and standalone parsing, shared | 30 attempts / minute |
| Synced folder management and manual scans | 30 attempts / minute |
| Document reference checks | 120 attempts / minute |
| Document evaluations | 2 attempts / minute |
| Document embedding batches and rebuild confirmations, shared | 60 requests / minute. A single-document batch covers up to 32 chunks. |
| Notice changes and desktop notification claims, shared | 10 attempts / minute, up to 10 notices per claim |
| Conversation text search | 30 requests / minute |
| Conversation export | 6 requests / minute |
| Confirmed bulk conversation deletion | 10 requests / minute |
| Backup creation, export copy, restore, deletion and import begin/finish, shared | 6 attempts / minute |
| Backup import chunks | 120 chunks / minute, each at most 8 MiB |
| Model preference and library updates | 20 attempts / minute |
| Model catalog reads, manual refreshes, connection checks and model verification, shared | 8 attempts / minute |
| Memory document, knowledge entry and retrieval operations using the memory quota | 30 attempts / minute |

Document-only search shares the tool request quota. Document uploads reuse the limited stream reader with a 33 MiB body and 32 MiB file allowance. Proxy buffering uses the larger of the media and document envelopes. Extraction has worker, timeout, expanded-size and per-workspace document limits. [Document knowledge](document-knowledge.md)

Bulk conversation deletion accepts at most 50 unique IDs and explicit confirmation within 16 KiB. Exports have message/source/output caps, preserve private media authorization, and omit raw tool arguments/settings. See [Conversation management](conversation-management.md). Archive state never replaces the credential check.

Media library regeneration requires strict `{ "confirm": true }` JSON within 16 KiB, then checks the recorded recipe and shared image quota before generation. Historical videos return 409 before any model call. Callers cannot override recorded parameters. Its list/detail APIs omit filesystem paths; message and generation-input references both prevent deletion. See [Media library](media-library.md).

Invalid requests and configuration failures consume the applicable quota. Rejected requests do not extend its window. The quota is deliberately independent of the credential and of `X-Forwarded-For` or `X-Real-IP`: opening a new window, clearing the cookie or changing an address cannot bypass the instance budget. The in-memory store holds at most 2,000 active keys and refuses new keys while full instead of evicting existing quotas. Expired entries are reclaimed.

Restarting the service resets request quotas. A fixed window can allow a burst at its boundary. Wait for `Retry-After` when the service returns `429`. Usage history and daily model allowances have their own storage and accounting.

## Workspace replacement and settings

Business requests and background work hold the workspace while in progress. An incompatible maintenance request can return `409`. During exclusive maintenance, new business requests can receive `503`. Disconnecting a chat reader does not release the background write guard. Backup uploads are ordered and bounded. Restore validates the archive, requires confirmation and creates a safety copy. See [Workspace backups](workspace-backups.md).

Send the version from the event stream's `ready` event in `X-RiA-Workspace` to bind a request to the workspace that owns the draft or action. A mismatch returns `409`. After replacement, reload the workspace and reconcile outstanding operations. Avoid resending a request with the new version automatically. [Workspace replacement](local-api.md#workspace-replacement)

Model settings accept up to 128 KiB of JSON per write. Partial updates and full replacements share the same local access, origin, workspace version and rate limit checks. Selecting a new embedding model schedules knowledge indexing. Saving unrelated preferences leaves the index alone. See [model settings and usage](model-usage.md).

A [catalog refresh](../src/lib/models/catalog.ts) has a 12-second deadline. The [catalog HTTP reader](../src/lib/models/providers/catalog-http.ts) rejects redirects and limits each response to 2 MiB by default. [OpenRouter listings](../src/lib/models/providers/openrouter.ts) allow 8 MiB. The paged reader accepts up to ten pages and rejects repeated or missing continuation cursors.

[Model verification](local-api.md#model-settings-and-usage) accepts a saved model reference and mode within 2 KiB. The server supplies the sample and resolves the configured connection. The client asks for confirmation before a potentially billable call. The request shares normal concurrency limits and usage accounting. A successful embedding check can resume pending indexing for the same selection.

## Access credential and origins

There is no application login. The credential lifetime depends on the runtime.

- **Desktop.** The Electron main process generates a session token when the application starts. It passes the token to the local service and sets an HttpOnly cookie for the window. A service restart during the same application session reuses the session token. The main process refreshes the cookie for the service origin. A separate per-service credential protects the [shutdown reservation](local-api.md).
- **Browser development.** Opening the printed entry link as a top-level navigation exchanges its one-time code for an HttpOnly, SameSite=Lax cookie. A new development server process requires a fresh entry link.

Without `APP_ORIGIN`, API Host values are restricted to localhost, 127.0.0.1 and ::1. A non-loopback Web host requires an exact HTTP(S) origin such as `https://assistant.example.invalid` with no path or trailing slash. The reverse proxy must preserve that Host and strip client-supplied forwarding headers; the application does not use forwarded host/IP values as authorization. Setting APP_ORIGIN alone does not make public deployment supported: this build is a single local workspace and is not intended to be exposed to a network.

Browser writes must be same-origin. Foreign/null Origin and cross-site or same-site Fetch Metadata are rejected, including uploads and cleanup. Native scripts without Origin/Fetch Metadata remain supported but still need the local credential. This intentionally retains local service probes and Electron main-process fetches. There is no permissive CORS allowlist, wildcard origin or cross-origin cookie flow.

Desktop uses the Host selected by the main process independently of `APP_ORIGIN`. It binds to loopback and checks the origin on writes.

Task notification claims are desktop-only and persist before native display to prevent replay. They carry only a notice's fixed title code, the task's name and an in-app link. A task's run is the same turn a message would be, with the conversation's own tools and permissions, and it never approves a tool call on the user's behalf. See [Tasks](tasks.md) for delivery limits.
