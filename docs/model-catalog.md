# Maintaining the model catalog

Open **Settings → Models** to browse a provider's official catalog. Add an entry to **My models** before selecting or calling it. A new installation starts with an empty library. The first chat model or image model that can generate from text fills that mode's empty default. Embedding requires a separate choice because selecting a model can start [background indexing](model-usage.md#call-attribution-and-admission).

A model's identity includes its provider. Adding the same model through two providers creates two entries with independent credentials, availability and [configured rates](model-usage.md#usage-and-estimates). The legacy `src/config/model.ts` list is used by the offline consistency script and fixtures. The running app reads provider catalogs and the local library.

Each provider has one adapter under `src/lib/models/providers/`; `index.ts` is the registry and `types.ts` the contract they all satisfy. An adapter owns that provider's conventions and nothing else: how to read its catalog, what shape a model id has there, how to build a chat/image/embedding model, and whether this instance holds its credentials. Everything above that file — the library, the defaults, the fallbacks, the leases, the usage log — identifies a model by `{ providerId, modelId }` and never reads a provider's protocol. To add a provider: write the adapter, register it in `src/lib/models/providers/index.ts`, add its id to `providerIds` in `src/lib/models/preferences-schema.ts`, and add the credential to the desktop settings store. A test fails the build if a registered adapter's id is not in that list, because otherwise a library row could name a provider the application cannot call.

**Modes come from what a model outputs.** Selection, defaults, fallbacks, templates, tasks and server calls use the modes in the saved library. A model that accepts video or images as input and outputs only text can still chat. OpenRouter rows that output images or video, even alongside text, cannot qualify for chat. An image listing must support image output. The chat image tool uses the image default.

When upgrading an older local library, RiA checks models listed for both chat and video against the same provider's cached chat catalog. An explicit text-only listing for the same model ID preserves its chat selection, including fallback and auxiliary use. A conflicting video output in that chat catalog disqualifies the model. Portable backups omit provider caches, so an older chat and video entry needs fresh confirmation from the catalog before it can chat again.

An image generator can keep a separate text chat listing. In older libraries, a single flag could mean that either chat or the image editor accepted pictures. When an editor accepted references and the backup lacks independent evidence for chat, RiA keeps the editor and the text selection. Refresh the chat catalog to confirm whether chat can also accept pictures.

For [OpenRouter images](https://openrouter.ai/docs/guides/overview/multimodal/image-generation), RiA checks the declared reference count and output formats. Editors that require an image can be selected explicitly once RiA verifies a compatible endpoint. Models that require more than four images or offer only unsupported formats such as SVG cannot be added for image generation. A catalog refresh updates restrictions on existing entries without deleting them. RiA checks the requested inputs before asking for approval and checks the selected model again before sending.

Catalog reads and direct additions check saved output metadata. An older cache entry without output details cannot restore a chat capability when a media listing identifies that model as a generator. Refreshing the catalog corrects saved capabilities and clears any incompatible default, fallback or internal sub-agent selection. Templates and tasks referring to a disqualified chat model ask for another model at use.

Adding a provider is therefore not a change to any call site. It is also not free: the adapter must implement the protocol it claims, and a model that appears in a catalog is not evidence that the adapter handles every capability it advertises.

## Caching and failure

RiA caches each provider and category for 24 hours. A failed refresh keeps the last successful snapshot and marks it stale. Check the reason before changing credentials. A rejected key, an unreachable host and a malformed response need different remedies. A failure in one category leaves the others intact. If only some rows are invalid, RiA keeps the valid rows and reports the skipped count.

A catalog refresh can update reasoning capabilities and correct generation modes for saved chat models. It need not replace the context window and output limit saved when a model was added. Check [context settings](context-management.md) before relying on a larger window. Removing a model clears matching defaults, fallbacks and internal or embedding model choices.

Catalog prices are displayed for comparison. Refreshing prices leaves the rates used for cost estimates unchanged.

## Availability is not routing

A missing row in a successful catalog response can mark a saved model as delisted. A failed catalog read can only establish that the catalog is unavailable. Neither status replaces the saved model. Its entry, media recipes and history remain. A call may still fail at the provider, where the configured [fallback rules](model-usage.md#optional-fallback) apply.

## Offline check

`npm run models:check` validates the legacy static file: ID shape, required labels and capabilities, duplicates, and that each default exists in its group. It reads no network and needs no key. It is a guard on a file the application no longer uses at runtime, so a green run says nothing about live provider availability.

To review a provider's own catalog without spending anything, save a model-list response outside the repository and compare it:

```powershell
npm.cmd run models:check -- --snapshot "D:\model-review\models.json"
```

The checker matches `data[].id` in the [OpenRouter model list](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-endpoints). It reads `input_modalities` and `output_modalities` both on the model and inside `architecture`, along with the older `architecture.modality` shorthand. Each output declaration must support the requested mode, and each input declaration must agree before the checker confirms image input. A zero `top_provider.max_completion_tokens` excludes a listing from both static groups. For duplicate IDs, a separate text listing can coexist with an image listing. Any video output for that ID rules out chat.

The command exits nonzero for missing entries, unavailable capability metadata or changed capabilities. A saved list can mix categories, so the checker needs explicit input and output declarations. A partial list can omit models still available elsewhere. Review flagged entries before editing the static file.

Real-provider acceptance is a separate, explicitly authorized check. Never treat a synthetic snapshot or a passing offline check as proof of current availability, price, quality or successful generation.
