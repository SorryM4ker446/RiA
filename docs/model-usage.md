# Model settings and usage

| What you want to check | Where to look |
| --- | --- |
| Available models, defaults, call limits and prices for estimates | **Settings → Models** |
| Calls and costs over the last 30 days | **Settings → Usage**. Choose **View call details** for individual attempts. |
| All calls behind one answer | **Execution records → [Turn usage](#turn-usage)** in the conversation |
| How much space the latest input used | The [context ring](context-management.md#usage-indicator) in the chat composer |
| Spending limits for automatic tasks | **Settings → Automation & notifications → Background task rules** |

In **Settings → Models**, choose a provider, browse the catalog and add the models you want to **My models**. Only saved models can be selected or called. The first chat model or image model that can generate from text fills an empty default for that mode. Later additions leave existing choices alone. Select an embedding model separately. A conversation remembers its mode and model choices across desktop restarts.

Search by provider name or ID. OpenRouter, OpenAI and Anthropic require an API key to browse. Without one, their catalog categories return no rows and make no upstream requests, including forced refreshes. DeepSeek can still show cached models and attempt a catalog read without a key. All providers require credentials for generation. Existing catalog snapshots are hidden but
retained, so configuring a key restores normal cache and refresh behavior. Saved
library entries and model preferences are preserved.

A model reached through OpenRouter and the same model reached directly are separate entries. Each uses that provider's credentials, availability and prices. Check the provider when choosing a default, fallback or rate.

Catalogs are cached for 24 hours per provider and category. Search covers the loaded catalog, including models further down the list. Refresh to check for changes. If a refresh fails, RiA can show the last successful snapshot with a warning. An entry listed as available can still fail if the account lacks access.

A delisted model keeps its library entry, history and media recipes. Removing a model clears matching defaults and fallbacks. An active request can finish while removal waits. Before using a conversation that still names the removed model, select another one. See [model catalog maintenance](model-catalog.md) for capability changes and older entries.

OpenRouter image models aggregate capabilities across providers. When a user adds an image-generation model, the app also requests its official per-endpoint records and marks reference-image support only when an endpoint advertises `input_references`. The catalog labels models that require references and disables adding models with no supported output format. Refresh the image catalog to update these restrictions for saved models. Endpoint availability and provider-specific limits can still change.

## Direct connections

With a DeepSeek, OpenAI or Anthropic key alone, you can add a chat model and use it directly. When model names match, the selector includes the provider and, if needed, the model ID. OpenAI and OpenRouter each support image generation, editing and embeddings. [Custom gateways](model-catalog.md#custom-connections) can declare these endpoints independently. Without a selected embedding model, memory search uses keywords.

**Thinking mode** is a workspace preference. Leaving the effort unset preserves the model default. Cache counts, when supplied, can affect [cost estimates](#usage-and-estimates).

- **OpenAI** uses Responses with `store: false`. RiA can replay encrypted reasoning and message phases on compatible tool steps. The adapter selects the nearest supported effort and requests `none` only where supported.
- **Anthropic** uses Messages. RiA can request adaptive thinking or effort when the catalog confirms support. During a tool sequence the direct adapter can return a complete set of [signed and redacted thinking blocks](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use) in order. This requires the same model, unchanged instructions, tools, preceding messages and calls, and matching results. Signatures and opaque blocks stay in memory for that request. Reopening a chat, resuming an approval or switching connections starts without them.
- **DeepSeek** omits the effort setting when thinking is off. With thinking enabled, RiA uses automatic tool choice when it cannot force a particular tool. A request that disables tools keeps them disabled.

### Reasoning in a conversation

RiA saves reasoning returned with the message so compatible tool requests can replay the information the provider requires. Workspace backups include this message data. During a reply, expand a section to read what the model shared. After [steering](conversation-management.md#changing-a-task-while-it-runs), the earlier reasoning and tool outcomes stay above your update. Later work appears below it. Hidden reasoning has no text to expand.

`DEEPSEEK_BASE_URL` overrides the endpoint for a proxy or an offline fixture. It changes where a request goes, never what it means, and carries no credential.

## When web search is not configured

RiA uses the selected chat provider's search route when available. A **Provider web search (extra cost)** badge identifies models with provider-side search. Check the tool picker for unavailable actions and their reasons. A template can also restrict which tools the model can use.

If there is no search route, RiA leaves the search tool out of the request. A lookup that failed or was skipped is distinct from a completed search with no matches. Check the reply and its execution records before relying on current information. A **No web search this turn** notice, when recorded, stays with the saved reply.

The chat model supplies the result count in its search call. RiA can still make a separate [planning call](web-search-budget-and-quality.md#limits-and-failure-handling) when a legacy tool caller omits the count. Provider limits and model call controls apply.

## Optional fallback

Fallback is off by default. You can choose one different backup model per mode. Switching models and retrying a request can each incur additional charges. Open **Settings → Usage → View call details** to check which attempts were made.

- A chat request can switch before the model starts returning text, reasoning or tool input. Even a tool fragment received before the first visible preview prevents a retry or switch. The backup must support the tools and images the request needs. RiA checks the input against its [context window](context-management.md#request-budgets) and uses that model for the remaining steps of the request.
- A chat request can switch after a missing model (404), a billing or credit limit (402), throttling (429), a server error or a connection failure. A 429 marked `insufficient_quota` skips transient retries. A fallback whose key has been cleared is skipped. Cancellation, invalid parameters, denied access and invalid credentials require a different response. Check **Settings → API keys** for a missing or rejected key.
- For transient failures before output, RiA can retry the same chat model up to three times while another model is available, or up to ten times otherwise. It honors a provider retry delay of up to a minute. Automatic calls under a spending ceiling skip these retries.
- After a switch, the local service can try the compatible backup first for five minutes. If the backup cannot fit a new request, RiA can plan the request again for the selected model. A successful call to that model clears the preference early. Restarting the service clears it too.
- RiA waits for a complete batch of tool calls and the protocol’s final response before executing local tools. A new tool ID alone cannot authorize repeating an earlier write after a retry or model switch. When the result is uncertain, review what happened before authorizing another attempt.

If a paid image request starts but returns no usable result, RiA keeps the need for confirmation when the conversation pauses for another question or approval. Older conversations can also require confirmation if the saved record does not show whether the request was sent. Check the provider’s usage before approving the same generation again.

When a text answer reaches its output limit without starting a tool call, RiA can request up to three continuations and append them to the same answer. RiA reports a cut-off tool call as incomplete and never resumes its arguments as text. A continuation is a separate model call.

A streaming tool preview shows what the model is preparing. RiA waits for a complete response before sending local actions for approval or execution. If the connection breaks, a tool argument ends midway through its JSON, or the provider sends conflicting endings, RiA withholds the batch. Once a batch is complete, each tool still checks its own input and permissions. Independent calls with the same arguments remain separate actions.

RiA rechecks access and cancellation after waiting for capacity. A local failure to record a chat attempt or confirm permission stops submission to both the selected model and its backup. Image generation also stops when permission is withdrawn.

Spending limits apply to each lookup. If a legacy call needs a separate planning request, that request is checked separately. For chat-based search, the estimate includes the provider prompt and search tool. For DeepSeek's standalone search endpoint, RiA uses the query and a 2,048-token output allowance for the estimate. The endpoint can return a different amount.

For tool-free chat, use an assistant template with an empty tool allowlist. Choosing an individual action in the tool picker leaves automatic tools available in ordinary chats.

An image fallback keeps the request's prompt and options. Choosing an explicit OpenAI quality, output format or mask pins the request to the selected model. For other requests, RiA can go directly to a compatible fallback if the primary cannot handle the selected references or requires an image for a text-only request. After submission, switching requires a retryable failure and a clear refusal such as [OpenRouter finding no eligible route](https://www.openrouter.ai/docs/api_reference/errors-and-debugging). A timeout, lost connection, uncertain output or reported charge stops automatic resubmission, even if a partial response lists a zero price. Check provider usage before trying again. Only attempts actually made appear in usage.

[Generating again from a saved media recipe](media-library.md#generate-again) is available only through `POST /api/media/:id/regenerate`. The API uses the provider and model recorded in the recipe. The desktop media library has no regeneration button.

## Usage and estimates

Open **Settings → Usage** for totals over the last 30 days. Choose **View call details** to browse up to 100 recent attempts. Scroll down to load more of that list. A source filter applies to both the totals and the list. If a refresh fails, check the warning and the source of the displayed results before interpreting the numbers.

Each row identifies the selected provider and model, mode, result, duration and any reported tokens, error code or fallback status. A retry gets its own row. Duration covers that attempt. Validation failures before admission create no row. An admitted attempt can be canceled locally before submission, for example when the notes change while a topic request is queued. Such attempts appear as canceled even though the provider received no request.

| Cost source | How to read it |
| --- | --- |
| Provider reported | RiA uses the USD cost returned with the response, including an explicit zero. |
| Configured estimate | RiA uses your prices for that provider and model at the time of the attempt. A per-request media rate takes precedence for images. Historical video costs retain their original values. |
| Unknown | Required counts or prices are missing, or a call has yet to settle. The known total excludes these amounts and shows how many attempts lack a cost. |

To estimate token costs, enter USD prices per million input and output tokens. Optional cache-read and cache-write rates apply when the provider reports the split. Each missing cache rate defaults to the ordinary input rate. The usage list shows totals. It does not show separate cache counts. [Catalog prices](model-catalog.md) are for comparison and do not populate your configured rates.

A failed call can still have a reported charge. Missing records, interrupted calls and provider omissions can leave gaps. Check the provider's bill for the amount due. The usage records contain no copy of prompts, credentials or provider error bodies.

RiA retains up to 5,000 completed attempts for up to 90 days, with cleanup as new attempts are recorded. Portable backups include retained call history.

RiA uses the [OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation) or the [OpenRouter Images API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation). It sends approved references as multipart files or inline data and decodes the returned image before storing it locally. Images from the chat tool, image mode and the regeneration API share this accounting. RiA records a reported charge even if the image is corrupt or exceeds the [storage limits](media-storage.md). A malformed success stops generation. Existing rows with unknown costs remain unknown.

## Local API and configuration

A prompt [task](tasks.md) uses chat model calls. The main model calls in an automatic run are recorded as `scheduled`. With **Run now**, they are recorded as `chat`. Daily briefs and weekly summaries can read [workspace activity](workspace-reviews.md) through a tool. Viewing the review in settings requires no model call.

`GET /api/models/catalog?mode=chat|image|embedding` returns the normalized catalogs grouped by provider (`{ catalogs: { openrouter: { chat, image, embedding } } }`) together with `providers`, which reports each provider's display name and whether this instance holds its credentials. `POST /api/models/catalog` refreshes one category (`{ "mode": "image" }`) or everything (`{}`); both accept an optional `providerId`. `POST /api/models/library` accepts `{ "action": "add"|"remove", "model": { "providerId", "modelId" } }`. `GET /api/models` returns `{ data, availability, recentFailures }`, where `availability` is keyed by `provider:model`; `PUT /api/models` accepts a complete strict preference object within 128 KiB and returns `{ data }`. Selected models and fallbacks must be compatible library members, fallback must differ from primary, and prices must be finite nonnegative numbers (maximum 1,000,000) or null. At most 100 model rate entries are accepted. `GET /api/usage` returns `{ data: { recent, totals, days } }`; it cannot query outside the local workspace. Responses are private/no-store and follow the normal local access checks.

The home page uses `GET /api/models?view=chat-default` to check whether a default chat model is selected. It returns only `{ data: { hasModel: boolean } }` and skips catalog and failure history reads. This flag does not check credentials or provider availability.

Settings pages use `PATCH /api/models` to send an atomic list of edits within the same 128 KiB limit. For example, changing the retention period sends the following request.

```json
{"changes":[{"path":["backupRetentionDays"],"before":30,"after":45}]}
```

Each path names one editable field. A model selection is a single provider and model pair. A rate or context limit uses the provider-qualified model ID as one path segment followed by the field name. The server checks each previous value against the latest preferences in one transaction. Other fields keep their latest values. Repeating an edit that already matches succeeds. A conflicting edit returns HTTP 409 and saves none of the changes. Review the current values before resubmitting. The response contains the updated preferences in `data`. The library and migration candidates remain server-managed. A full replacement with `PUT` requires the current version 4 schema and has no per-field conflict checks. Only stored settings and backups accept older versions.

Version 4 preferences identify each model by `{ providerId, modelId }`. Older version 1 settings become migration candidates. Version 2 IDs become OpenRouter references. Versions 1–3 upgrade on read. Video mode becomes chat and video-only models leave the selectable library. If no chat model is configured, select one before sending. Supported settings include `defaultMode`, primary and fallback choices for chat and images, `embedding`, `auxiliary`, `contextLimits`, `rates`, `backupRetentionDays` and `backupMaxCount`. The server manages `library` and `legacyCandidates`.

Rates are keyed by `provider:model` and can include `inputPerMillion`, `outputPerMillion`, `cacheReadPerMillion`, `cacheWritePerMillion` and `perRequest`. A null rate is unspecified. Read the latest object before replacing it.

Selecting a different embedding model schedules background indexing of documents and knowledge entries. RiA matches vectors by connection, model and dimension. If an endpoint changes vector width under the same ID, review the affected counts and confirm the rebuild in **Knowledge**. Keyword retrieval remains available while matching vectors are missing.

The local server contacts the selected provider using its own key. For browser development, see the four variables in [.env.example](../.env.example). The desktop app reads [encrypted local settings](desktop.md). `EMBEDDING_MODEL_ID` is read only as a migration candidate when upgrading pre-library preferences and does not select a runtime model. Preferences and library membership are included in [workspace backups](workspace-backups.md); catalog snapshots are a refreshable cache.


## Turn usage

In a conversation, open **Execution records** and expand an answer. **Turn usage** shows the call count, cumulative input and output tokens and known USD cost. Each admitted attempt counts once, including retries, fallbacks and continuations. Sending the same input three times counts it three times. The total can therefore exceed the model's [context window](context-management.md#usage-indicator).

- [Steering](conversation-management.md#changing-a-task-while-it-runs), answering a question and resuming after approval keep the same answer. An update can lead to more model calls. Several updates can also reach the model in one call.
- A queued message, **Decline & steer**, regeneration or a new message after stopping starts a separate answer.
- Sub-agent calls belong to the launching answer even if they finish later. A new reply triggered by a late report has its own totals. A summary started for the answer counts once even if a later request waits for it. Independent work such as post-answer compaction, memory extraction, topic sorting and indexing stays in the general usage history.

The open panel refreshes while work continues. It separates provider charges from estimates and marks missing token counts, pending calls, unknown costs and incomplete totals. If the update fails, use the retry control. An interrupted answer with no saved content or execution record can still leave attempts under **Settings → Usage**.

Turn totals stay with the local conversation even after individual calls are pruned. Portable backups include retained call history but omit these counters and their links. An older or restored answer may have no totals. A partial history or the 100-stage message history boundary is flagged.

Automatic tasks retain their background spending limits when an approval resumes the answer, including subsequent main model and sub-agent calls. A manual run still uses foreground controls, including a separate turn woken to deliver a late sub-agent report. A batch that includes an automatic task report uses the automatic limits. If such a batch arrives during a foreground report notice, it waits for its own turn. Older reports without a recorded origin fall back to the conversation’s task association. The known cost shown for an answer is independent of the estimated allowance reserved before each background call. Stopping a call cannot establish what the provider charged. There is no additional cumulative conversation or task ceiling.

## Call attribution and admission

Document semantic indexing reuses the selected embedding model and the existing
allowlist, admission and per-attempt usage recording. Selecting the model enables background indexing in batches of up to 32 pending document snippets. Completed snippets are reused. Hybrid document queries make an embedding request
only when compatible indexed vectors exist. Both indexing and queries may incur
provider costs; neither performs automatic embedding retries. Vectors stay in
SQLite and are isolated by provider/model/context. Changing the model excludes
old vectors until the corresponding text has been indexed again. See [Document knowledge](document-knowledge.md)
for indexing progress, failure recovery, data sharing and backup behavior.

In **Settings → Usage**, filter by source to narrow the recent attempts and the 30-day totals together. The same filter is available through `GET /api/usage?source=summary` and the other source values below.

| Source | Work it includes |
| --- | --- |
| `chat` | Interactive chat and the main model in a manually started task |
| `scheduled` | Main model and approval reviews for automatic tasks, including a resumed approval |
| `summary` | Conversation compaction and a generated [context handoff](subagents.md#choosing-context) for a new sub-agent |
| `agent` | Model calls made by a task sub-agent |
| `tool` | Search lookups, any separate planning requests, interactive approval reviews and older memory calls recorded as internal tasks |
| `memory-extraction` | Reading conversation evidence to update [long-term memory](long-term-memory.md), including attempts that leave the notes unchanged |
| `memory-topics` | [Sorting notes into topics](long-term-memory.md#topics) for browsing in Settings, including retries |
| `embedding` | Indexing and semantic queries |
| `media` | Image generation and historical video calls |
| `unattributed` | Older attempts with no recorded source |

A summary is attributed to the model that wrote it. That may be the [internal sub-agent model](context-management.md#internal-sub-agent-model).

**Settings → Models → Model call limits** controls [concurrent calls](conversation-management.md#when-every-place-is-taken) and the budget time zone. The defaults are eight simultaneous calls and the computer's time zone.

Under **Settings → Automation & notifications → Background task rules**, set automatic runs per day (default 1,000) and optional estimated USD limits per call and per day. A run counts once even when it makes several calls. Each eligible call consumes its own estimated amount. Setting the run limit to zero blocks new automatic prompt runs. See [background task rules](tasks.md#background-task-rules).

An automatic turn shares its spending allowance with calls it needs for summaries, sub-agent handoffs, search, embeddings and media. Each keeps its source label. Independent history maintenance after the turn and manual compaction do not use the task allowance. An approval keeps the spending rules of the turn that requested it, even when a task starts waiting for the same conversation.

Under **Settings → Models → Model call limits**, set **Image generation requests per 60 seconds** from 1 to 1,000. The default is 12. Image requests in chat, image mode and the regeneration API share one 60-second window. Changing the limit keeps the count already used in that window. Admitted requests can finish. Automatic tasks also keep their spending limits.

A call waiting for a free place can be stopped. Once admitted, the attempt is recorded as pending before submission. Each retry, fallback and continuation goes through the same checks. Failure or cancellation releases the place but a submitted call can still consume its estimated allowance. Restart marks outstanding attempts interrupted without sending them again.

Spending limits use an estimate of the request, including text, tools, images and output capacity. When a monetary limit is active, missing prices can block an automatic call. A model with no known output limit uses a planning cap for these calls. Provider token counts, routing and additional fees can differ. Use provider-side controls for a strict billing cap.

**Compaction calls per request** defaults to 20 and is shared by the chat request and its sub-agents. After exhaustion, ordinary [compaction](context-management.md#task-state-and-recovery) can continue with labelled excerpts. A sub-agent that needs a summary can proceed from its brief alone only when required constraints are preserved.

Daily allowances follow the selected budget time zone. Changing it selects a different period. RiA retains the counters locally for 90 days across portable backup restores. Restored pending attempts are marked interrupted with unknown cost.

When a scheduled turn calls the image generation tool, it reserves the model's configured per-media-call estimate under the background per-call and daily ceilings before sending the request. The same check applies when a user approves a call from that scheduled turn. Each fallback is checked with its own estimate, and a submitted primary attempt keeps its reservation if it fails. The completed image usage row has the `media` source. Model calls that review actions during the scheduled turn also use its background budget. Starting a task manually uses the foreground controls, as does generating an image directly.

### Catalog prices

Catalog prices are shown in USD per million tokens for input, output, cache and reasoning. Media and search prices use the units the provider supplied. Open a model's prices to compare providers, billable items and variants such as image resolution or quality. Unknown units and missing quotes are marked. A failed price refresh can leave an earlier quote with its timestamp and a warning. Check your provider's current rates before setting prices for estimates.
