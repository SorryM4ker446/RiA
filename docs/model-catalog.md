# Maintaining the model catalog

Open **Settings → Models** to browse a provider's official catalog. Add an entry to **My models** before selecting or calling it. A new installation starts with an empty library. The first model you add for chat, image generation or video generation fills that mode's empty default. Embedding requires a separate choice because selecting a model can start [background indexing](model-usage.md#call-attribution-and-admission).

A model's identity includes its provider. Adding the same model through two providers creates two entries with independent credentials, availability and [configured rates](model-usage.md#usage-and-estimates). The legacy `src/config/model.ts` list is used by the offline consistency script and fixtures. The running app reads provider catalogs and the local library.

Each provider has one adapter under `src/lib/models/providers/`; `index.ts` is the registry and `types.ts` the contract they all satisfy. An adapter owns that provider's conventions and nothing else: how to read its catalog, what shape a model id has there, how to build a chat/image/video/embedding model, and whether this instance holds its credentials. Everything above that file — the library, the defaults, the fallbacks, the leases, the usage log — identifies a model by `{ providerId, modelId }` and never reads a provider's protocol. To add a provider: write the adapter, register it in `src/lib/models/providers/index.ts`, add its id to `providerIds` in `src/lib/models/preferences-schema.ts`, and add the credential to the desktop settings store. A test fails the build if a registered adapter's id is not in that list, because otherwise a library row could name a provider the application cannot call.

**Modes come from what a model outputs.** A model is offered for a mode only when its library entry lists that mode, and every check (the message box's model list, the default and fallback settings, templates, tasks, and the server before any call) reads that list. OpenRouter's text catalog also lists image models that write text beside their pictures (Nano Banana and the like); a row that outputs images or video is not a chat model, so the chat catalog leaves it out (without counting it as a skipped row), and it is offered for pictures from the image catalog. A chat model that reads images but writes only text stays a chat model, and a model listed in both catalogs whose text row writes only text is offered for both. Chat rows record the outputs the catalog gave (`outputs`), so adding a model while an older cached chat catalog is still in use does not make an image model a chat model again. Reading an older cached OpenRouter chat catalog triggers a refresh to obtain the output metadata. A successful refresh corrects saved entries: their declared generation modes replace the chat qualification and any chat default, fallback or internal sub-agent selection pointing at them is cleared. The model settings and open chat pick up the corrected preferences; templates and tasks that named it are refused at use with a request to choose another. The chat image tool always uses the image mode's own default.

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

The comparison uses `data[].id` and `architecture.input_modalities` / `output_modalities` from the [OpenRouter model-list contract](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-endpoints). It flags missing entries, unavailable capability metadata and modality changes, and exits nonzero when review is needed. A partial or modality-specific snapshot can report missing items that still exist elsewhere; review them rather than deleting them automatically.

Real-provider acceptance is a separate, explicitly authorized check. Never treat a synthetic snapshot or a passing offline check as proof of current availability, price, quality or successful generation.
