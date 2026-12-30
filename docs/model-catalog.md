# Maintaining the model catalog

Open **Settings → Models** to browse a provider's official catalog. Add an entry to **My models** before selecting or calling it. A new installation starts with an empty library. The first chat model or image model that can generate from text fills that mode's empty default. Embedding requires a separate choice because selecting a model can start [background indexing](model-usage.md#call-attribution-and-admission).

A model's identity includes its provider. Adding the same model through two providers creates two entries with independent credentials, availability and [configured rates](model-usage.md#usage-and-estimates). The legacy `src/config/model.ts` list is used by the offline consistency script and fixtures. The running app reads provider catalogs and the local library.

## Model capabilities

**Modes come from what a model outputs.** Selection, defaults, fallbacks, templates, tasks and server calls use the modes in the saved library. A model that accepts video or images as input and outputs only text can still chat. OpenRouter rows that output images or video, even alongside text, cannot qualify for chat. An image listing must support image output. The chat image tool uses the image default.

When upgrading an older local library, RiA checks models listed for both chat and video against the same provider's cached chat catalog. An explicit text-only listing for the same model ID preserves its chat selection, including fallback and auxiliary use. A conflicting video output in that chat catalog disqualifies the model. Portable backups omit provider caches, so an older chat and video entry needs fresh confirmation from the catalog before it can chat again.

An image generator can keep a separate text chat listing. In older libraries, a single flag could mean that either chat or the image editor accepted pictures. When an editor accepted references and the backup lacks independent evidence for chat, RiA keeps the editor and the text selection. Refresh the chat catalog to confirm whether chat can also accept pictures.

For [OpenRouter images](https://openrouter.ai/docs/guides/overview/multimodal/image-generation), RiA checks the declared reference count and output formats. Editors that require an image can be selected explicitly once RiA verifies a compatible endpoint. Models that require more than four images or offer only unsupported formats such as SVG cannot be added for image generation. A catalog refresh updates restrictions on existing entries without deleting them. RiA checks the requested inputs before asking for approval and checks the selected model again before sending.

Catalog reads and direct additions check saved output metadata. An older cache entry without output details cannot restore a chat capability when a media listing identifies that model as a generator. Refreshing the catalog corrects saved capabilities and clears any incompatible default, fallback or internal sub-agent selection. Templates and tasks referring to a disqualified chat model ask for another model at use.

## Caching and failure

RiA caches each provider and category for 24 hours. A failed refresh keeps the last successful snapshot and marks it stale. Check the reason before changing credentials. A rejected key, an unreachable host and a malformed response need different remedies. A failure in one category leaves the others intact. If only some rows are invalid, RiA keeps the valid rows and reports the skipped count.

A catalog refresh can update reasoning capabilities and correct generation modes for saved chat models. It need not replace the context window and output limit saved when a model was added. Check [context settings](context-management.md) before relying on a larger window. Removing a model clears matching defaults, fallbacks and internal or embedding model choices.

Catalog prices are displayed for comparison. Refreshing prices leaves the rates used for cost estimates unchanged.

## Availability is not routing

A missing row in a successful catalog response can mark a saved model as delisted. A failed catalog read can only establish that the catalog is unavailable. Neither status replaces the saved model. Its entry, media recipes and history remain. A call may still fail at the provider, where the configured [fallback rules](model-usage.md#optional-fallback) apply.

## Provider integration

The library, defaults, fallbacks and usage records identify a model by `{ providerId, modelId }`. The [AI client](../src/lib/ai/client.ts) resolves that pair through the [provider registry](../src/lib/models/providers/index.ts). Each [adapter](../src/lib/models/providers/types.ts) checks credential availability, validates model IDs, reads the catalog and constructs AI SDK models for the modes it supports. The client and its [chat and embedding wrappers](../src/lib/models/observe-language.ts) use [model leases](../src/lib/models/preferences.ts) to check library membership and coordinate active calls with removal.

When adding a provider, check the following integration points.

1. **Registration.** Implement `ModelProvider`, register the adapter and add its ID to [`providerIds`](../src/lib/models/preferences-schema.ts). Verify each advertised capability against the request and response formats RiA supports.
2. **Reasoning history.** [Reasoning replay](../src/lib/models/reasoning-replay.ts) looks up a protocol by provider ID. Map the new ID to a supported protocol or explicitly skip replay for that provider. Extending the ID type alone leaves the protocol lookup incomplete.
3. **Desktop credentials.** For a provider with its own key, connect the [settings form](../src/features/settings/service-settings.tsx), [desktop bridge types](../src/types/desktop.d.ts) and [encrypted storage and service environment](../electron/settings.ts). Check that the setup checklist and [packaged app startup](../electron/main.ts) recognize a configuration with only the new key.
4. **Verification.** Run `npm run typecheck` and update the [model management tests](../tests/server/model-management.test.ts) to cover the new provider in `GET /api/models`, including when its key is missing. Keep the check that every registered ID can appear in a saved model reference.

Some features also interpret provider data outside the adapter. Review the consumers affected by a protocol change.

| Feature | Where provider details matter |
| --- | --- |
| Catalog refresh | [Catalog](../src/lib/models/catalog.ts) checks whether cached OpenRouter entries have enough output and image metadata. |
| Billing | [Usage](../src/lib/models/usage.ts) reads OpenRouter and DeepSeek charge fields before considering [configured estimates](model-usage.md#usage-and-estimates). |
| Reasoning | [Reasoning replay](../src/lib/models/reasoning-replay.ts) uses the originating protocol and model to decide which details can be sent again. |
| Web search | [Route selection](../src/tools/definitions/search-route.ts) picks an available search path. [Provider search](../src/tools/definitions/provider-search.ts) builds and submits the corresponding HTTP request. |

### OpenRouter image requests

Chat, image mode and library regeneration share [`generateStoredImage`](../src/lib/media/generation.ts). It calls the AI SDK's `generateImage` with the model returned by `getImageModel` and disables SDK retries. RiA's [OpenRouter adapter](../src/lib/models/providers/openrouter.ts) implements the SDK image interface and sends generation and editing requests to `POST /api/v1/images`. It includes reference images inline, bounds the response size and decodes the returned pixels to check format and integrity.

An unusable image can still incur a charge. The adapter preserves a reported `usage.cost`, including zero, even when decoding fails. The generation service records the attempt and blocks automatic resubmission if the provider charged for it or billing is uncertain. After submission, a [compatible fallback](model-usage.md#optional-fallback) requires a retryable failure and evidence of refusal or a zero charge. Library regeneration uses only the recorded model. See the [adapter tests](../tests/server/providers-fixes.test.ts) and [image failure tests](../tests/server/image-response.test.ts).

## Offline check

`npm run models:check` validates ID shape, required labels and capabilities, duplicate entries and default membership in each group of the legacy static file. It runs offline without a key. Live provider availability requires separate verification.

To compare a saved OpenRouter model list offline, keep the response outside the repository and pass its path to the checker.

```powershell
npm.cmd run models:check -- --snapshot "D:\model-review\models.json"
```

The checker matches `data[].id` in the [OpenRouter model list](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-endpoints). It reads `input_modalities` and `output_modalities` both on the model and inside `architecture`, along with the older `architecture.modality` shorthand. Each output declaration must support the requested mode, and each input declaration must agree before the checker confirms image input. A zero `top_provider.max_completion_tokens` excludes a listing from both static groups. For duplicate IDs, a separate text listing can coexist with an image listing. Any video output for that ID rules out chat.

The command exits nonzero for missing entries, unavailable capability metadata or changed capabilities. A saved list can mix categories, so the checker needs explicit input and output declarations. A partial list can omit models still available elsewhere. Review flagged entries before editing the static file.

Real-provider acceptance is a separate, explicitly authorized check. Never treat a synthetic snapshot or a passing offline check as proof of current availability, price, quality or successful generation.
