# Maintaining the model catalog

Open **Settings → Models** to browse a provider's official catalog. Add an entry to **My models** before selecting or calling it. A new installation starts with an empty library. The first chat model or image model that can generate from text fills that mode's empty default. Embedding requires a separate choice because selecting a model can start [background indexing](model-usage.md#call-attribution-and-admission).

A model's identity includes its provider. Adding the same model through two providers creates two entries with independent credentials, availability and [configured rates](model-usage.md#usage-and-estimates). The legacy `src/config/model.ts` list is used by the offline consistency script and fixtures. The running app reads provider catalogs and the local library.

## Supported connections

| Provider | Model API | Modes in RiA |
| --- | --- | --- |
| OpenRouter | OpenRouter AI SDK and gateway image endpoint | Chat, image generation and supported reference edits, embeddings |
| DeepSeek | Chat Completions | Chat |
| OpenAI | [Responses](https://developers.openai.com/api/docs/guides/function-calling) via `@ai-sdk/openai`, [Images](https://developers.openai.com/api/docs/guides/image-generation), [Embeddings](https://developers.openai.com/api/docs/guides/embeddings) | Chat, image generation and editing, embeddings |
| Anthropic | [Messages](https://platform.claude.com/docs/en/api/messages/create) via `@ai-sdk/anthropic` | Chat |
| Custom desktop connection | Responses, Chat Completions or Messages | Chat, plus explicitly configured OpenAI-compatible image and embedding endpoints on Responses and Chat Completions connections |

Image input is a chat capability. Generating an image requires a separate image model. The web search tool uses the selected model’s provider. Supported OpenAI and Anthropic models can search alongside the OpenRouter and DeepSeek routes. Account permissions and fees apply. A custom connection does not inherit hosted search or provider-specific reasoning history. A direct connection uses the provider's official endpoint and API key.

The [OpenAI model list](https://developers.openai.com/api/reference/resources/models/methods/list/) includes unrelated products and omits capability data. The [OpenAI adapter](../src/lib/models/providers/openai.ts) intersects account access with documented Responses families and dated snapshots known to support tools and image input. New families need a capability review before they appear. The [Anthropic adapter](../src/lib/models/providers/anthropic.ts) reads capabilities and token limits from the [paginated model list](https://platform.claude.com/docs/en/api/models/list). A failed page invalidates the refresh. Configure rates for cost estimates with either provider.

Open **Test individual endpoints** in the API key settings to check OpenAI or Anthropic before saving. OpenAI directory choices are grouped by chat, image and embedding support. Choosing an ID leaves all paid checks idle until you confirm one. The service checks that the OpenAI adapter supports the requested use before sending a sample. Direct Anthropic probes use the same streaming options as chat. Compatible Messages gateways disable eager tool input for both.

### Custom connections

Use **Settings → API keys → Add connection**. Choose a unique name, the chat protocol and an API root such as `https://gateway.example/v1`. HTTPS is required except for loopback development servers. Check the destination before entering a key. Messages uses `x-api-key`. The two OpenAI protocols use a bearer token. The desktop app encrypts the key using the OS credential store. Changing the URL or protocol requires a key for the new destination and creates a new connection identity. Deleted and replaced connections leave their previous library references unconfigured.

Fetching the directory reads `/models`. If the directory is unavailable, enter a model ID manually. The current ID and previously verified chat models remain available in the model picker. A directory listing establishes only that the account can list models. Test the model before relying on its tools or vision.

The optional chat check uses a simulated tool and sample image. Confirm up to five billable calls for Chat Completions or six for Responses and Messages. Tool use requires a working stream, a valid tool call and a successful return of the result. User pictures and pictures in tool results have separate checks. The Chat Completions adapter cannot send pictures in tool results. A transport failure stops the sequence and preserves past results.

Save to retain checks for each tested model. Switch IDs to see or clear each record. Changing the key, address or protocol clears the previous checks. If the OS key store becomes unavailable, RiA keeps the connection details and reports which keys it cannot read. You can replace or remove an affected key without clearing the rest.

For compatible gateways, declare individual image and embedding model IDs in the advanced options. Test generation, reference editing and embeddings separately. Each test sends one potentially billable request after confirmation. Save a successful edit test to enable references. A rejected sample or clearing the edit check withdraws this capability when saved. A temporary outage preserves the previous result. None of these checks proves future account access. Add models in **Settings → Models** and select the defaults for each use.

## Model capabilities

**Modes come from what a model outputs.** Selection, defaults, fallbacks, templates, tasks and server calls use the modes in the saved library. A model that accepts video or images as input and outputs only text can still chat. OpenRouter rows that output images or video, even alongside text, cannot qualify for chat. An image listing must support image output. The chat image tool uses the image default.

When upgrading an older local library, RiA checks models listed for both chat and video against the same provider's cached chat catalog. An explicit text-only listing for the same model ID preserves its chat selection, including fallback and auxiliary use. A conflicting video output in that chat catalog disqualifies the model. Portable backups omit provider caches, so an older chat and video entry needs fresh confirmation from the catalog before it can chat again.

An image generator can keep a separate text chat listing. In older libraries, a single flag could mean that either chat or the image editor accepted pictures. When an editor accepted references and the backup lacks independent evidence for chat, RiA keeps the editor and the text selection. Refresh the chat catalog to confirm whether chat can also accept pictures.

For [OpenRouter images](https://openrouter.ai/docs/guides/overview/multimodal/image-generation), RiA checks the declared reference count and output formats. Editors that require an image can be selected explicitly once RiA verifies a compatible endpoint. Models that require more than four images or offer only unsupported formats such as SVG cannot be added for image generation. A catalog refresh updates restrictions on existing entries without deleting them. RiA checks the requested inputs before asking for approval and checks the selected model again before sending.

Catalog reads and direct additions check saved output metadata. An older cache entry without output details cannot restore a chat capability when a media listing identifies that model as a generator. Refreshing the catalog corrects saved capabilities and clears any incompatible default, fallback or internal sub-agent selection. Templates and tasks referring to a disqualified chat model ask for another model at use.

## Caching and failure

RiA caches each provider and category for 24 hours. A failed refresh keeps the last successful snapshot and marks it stale. Check the reason before changing credentials. A rejected key, an unreachable host and a malformed response need different remedies. A failure in one category leaves the others intact. If only some rows are invalid, RiA keeps the valid rows and reports the skipped count.

OpenAI and Anthropic directories reflect account access. Replacing or clearing the key invalidates the previous directory and its errors. The desktop keeps a matching cache across restarts. In browser development these directories expire when the local service exits. Gateway directories follow the saved connection revision. Your model library and conversation history survive a directory change.

A catalog refresh can update reasoning capabilities and correct generation modes for saved chat models. It need not replace the context window and output limit saved when a model was added. Check [context settings](context-management.md) before relying on a larger window. Removing a model clears matching defaults, fallbacks and internal or embedding model choices.

Catalog prices are displayed for comparison. Refreshing prices leaves the rates used for cost estimates unchanged.

## Availability is not routing

A missing row in a successful catalog response can mark a saved model as delisted. A failed catalog read can only establish that the catalog is unavailable. Neither status replaces the saved model. Its entry, media recipes and history remain. A call may still fail at the provider, where the configured [fallback rules](model-usage.md#optional-fallback) apply.

## Provider integration

The library, defaults, fallbacks and usage records identify a model by `{ providerId, modelId }`. The [AI client](../src/lib/ai/client.ts) resolves that pair through the [provider registry](../src/lib/models/providers/index.ts). Each [adapter](../src/lib/models/providers/types.ts) checks credential availability, validates model IDs, reads the catalog and constructs AI SDK models for the modes it supports. The client and its [chat and embedding wrappers](../src/lib/models/observe-language.ts) use [model leases](../src/lib/models/preferences.ts) to check library membership and coordinate active calls with removal.

The AI SDK handles request encoding, event decoding and usage normalization for direct OpenAI and Anthropic calls. RiA checks the completion of tool batches before releasing them for approval or execution. A parsed call can arrive before the provider reports a truncated response. After receiving an action fragment, RiA cannot safely start a fresh attempt. The [DeepSeek transport](../src/lib/models/providers/deepseek-chat.ts) uses AI SDK provider utilities and keeps protocol-specific handling for fragmented tool names, conflicting finish events and image results.

When adding or upgrading a provider, review every existing use independently. Check chat, visual input, tool calls and their results, reasoning history, image generation and editing, embeddings, search and citations. For each, distinguish upstream support from the modes RiA exposes and the access verified for a given account and model. Record any gap and its effect. A directory response only verifies directory access.

Check the following integration points.

1. **Registration.** Add public facts to the [provider definitions](../electron/model-providers.ts) and the matching SDK adapter to the typed registry. The definitions drive the persisted ID schema, mode picker, credential fields and setup checks. A preset can opt into direct tests with a fixed `baseURL` and `probeDefaults` once its protocol and supported modes have been verified. The settings form and the service use the same registration to decide which tests to allow. Keep provider IDs stable. Keep credentials and SDK factories out of the public definitions.
2. **Protocol.** Prefer a maintained SDK adapter. Validate the official endpoint, model IDs, supported inputs, tools, errors and usage. [Reasoning replay](../src/lib/models/reasoning-replay.ts) is opt-in. OpenAI uses stateless Responses with encrypted reasoning bound to the originating model. Cross-provider fallbacks drop those native items. The direct Anthropic adapter keeps [intact signed thinking blocks](../src/lib/models/providers/anthropic-replay.ts) in memory only for matching tool steps within one request.
3. **Desktop.** Verify first launch, saving, restarting and independently clearing credentials with the [desktop settings tests](../tests/e2e/desktop-provider-settings.spec.ts). Check service environment isolation and prevent credentials from reaching child tools. Update [.env.example](../.env.example) for browser development.
4. **Validation.** Run `npm run typecheck`, the [registry tests](../tests/server/model-management.test.ts) and SDK request tests against offline responses. Include missing credentials, interrupted tool streams, same-name models, fallback eligibility and per-provider accounting. Verify the searchable picker and unsaved edits with [the settings tests](../tests/e2e/settings-layout.spec.ts). Exercise [desktop gateway changes](../tests/e2e/desktop-gateways.spec.ts), including cross-restart image edits and retrieval after an embedding switch. Check model selection with only the new provider configured and alongside other providers.

Some features also interpret provider data outside the adapter. Review the consumers affected by a protocol change.

| Feature | Where provider details matter |
| --- | --- |
| Catalog refresh | [Catalog](../src/lib/models/catalog.ts) checks whether cached OpenRouter entries have enough output and image metadata. |
| Billing | [Usage](../src/lib/models/usage.ts) reads reported provider charges before considering [configured estimates](model-usage.md#usage-and-estimates). |
| Reasoning | [Reasoning replay](../src/lib/models/reasoning-replay.ts) uses the originating protocol and model to decide which details can be sent again. |
| Web search | [Route selection](../src/tools/definitions/search-route.ts) picks an available search path. [Provider search](../src/tools/definitions/provider-search.ts) builds and submits the corresponding HTTP request. |

### Direct OpenAI images and embeddings

The [SDK adapter](../src/lib/models/providers/openai-media.ts) sends text prompts to `/images/generations` and reference images to `/images/edits`. Both use the shared image service, including the agent tool’s authorization checks, recording and asset storage. In image mode, choose a square, landscape or portrait size, quality and PNG, JPEG or WebP output. Supply a nonempty prompt for OpenAI generation and editing. To apply a mask, attach the source first, then select a PNG of matching dimensions with a fully transparent area to edit. The four-attachment limit includes the mask. The saved recipe keeps the original references and options. Missing assets, invalid inputs and ambiguous submission outcomes cannot silently start another generation.

Embeddings use `/embeddings`. RiA checks batch indices and dimensions before using a response and associates vectors with the connection and model. After a model switch RiA queues new indexing. If a connection returns a different vector width for the same model, confirm the [rebuild in Knowledge](document-knowledge.md) before replacing stored vectors. Keyword retrieval remains available.

### OpenRouter image requests

Chat, image mode and library regeneration share [`generateStoredImage`](../src/lib/media/generation.ts). It calls the AI SDK's `generateImage` with the model returned by `getImageModel` and disables SDK retries. RiA's [OpenRouter adapter](../src/lib/models/providers/openrouter.ts) implements the SDK image interface and sends generation and editing requests to `POST /api/v1/images`. It includes reference images inline, bounds the response size and decodes the returned pixels to check format and integrity.

An unusable image can still incur a charge. The adapter preserves a reported `usage.cost`, including zero, even when decoding fails. The generation service records the attempt and blocks automatic resubmission if the provider charged for it or billing is uncertain. After submission, a [compatible fallback](model-usage.md#optional-fallback) requires a retryable failure and an explicit refusal without evidence of a charge or a partial result. Library regeneration uses only the recorded model. See the [adapter tests](../tests/server/providers-fixes.test.ts) and [image failure tests](../tests/server/image-response.test.ts).

## Offline check

`npm run models:check` validates ID shape, required labels and capabilities, duplicate entries and default membership in each group of the legacy static file. It runs offline without a key. Live provider availability requires separate verification.

To compare a saved OpenRouter model list offline, keep the response outside the repository and pass its path to the checker.

```powershell
npm.cmd run models:check -- --snapshot "D:\model-review\models.json"
```

The checker matches `data[].id` in the [OpenRouter model list](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-endpoints). It reads `input_modalities` and `output_modalities` both on the model and inside `architecture`, along with the older `architecture.modality` shorthand. Each output declaration must support the requested mode, and each input declaration must agree before the checker confirms image input. A zero `top_provider.max_completion_tokens` excludes a listing from both static groups. For duplicate IDs, a separate text listing can coexist with an image listing. Any video output for that ID rules out chat.

The command exits nonzero for missing entries, unavailable capability metadata or changed capabilities. A saved list can mix categories, so the checker needs explicit input and output declarations. A partial list can omit models still available elsewhere. Review flagged entries before editing the static file.

Real-provider acceptance is a separate, explicitly authorized check. Never treat a synthetic snapshot or a passing offline check as proof of current availability, price, quality or successful generation.
