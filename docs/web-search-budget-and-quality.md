# Web search routing and evidence

RiA exposes one `webSearch` tool. The model decides when a question needs a lookup. Search runs through the selected chat model's provider using that provider's key. [Assistant templates](assistant-templates.md#tools-and-permissions) can enable search and [reading a page](#reading-a-page) independently.

| Selected provider | Preferred search path |
| --- | --- |
| DeepSeek `deepseek-v4-pro` | Native `web_search` through the official Responses API |
| Other DeepSeek chat models, including Flash | Official independent `POST /v1/tools/search`; structured results go back to the chat model |
| OpenRouter | Gateway `openrouter:web_search`, with gateway engine selection |
| OpenAI models with web search | [Responses web search](https://developers.openai.com/api/docs/guides/tools-web-search/) with `max_tool_calls: 1` |
| Anthropic Claude models | [Messages web search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) using `web_search_20250305` with `max_uses: 1` |
| Custom connection or unsupported model | Hosted search unavailable |
| No provider key for the selected model | Search is unavailable and reported as not configured |

Account permissions apply even when a model supports search. A chat fallback to another provider does not authorize that provider to receive the search query. RiA checks the active model again before sending the request. OpenAI and Anthropic results need a completed search and a valid citation before RiA forwards an evidence summary. Retrieved URLs can still be listed separately. [Reading a page](#reading-a-page) retains its own permission and network checks.

The native DeepSeek capability is documented for that exact model. Independent DeepSeek searches accept up to 128 Unicode characters; oversized queries are reported for reformulation instead of silently truncating operators. Configure the selected provider key normally. `DEEPSEEK_BASE_URL` also applies to search, so a DeepSeek-compatible endpoint must implement the search routes to provide search.

Sources: [DeepSeek Search](https://api-docs.deepseek.com/guides/search/), [DeepSeek Responses](https://api-docs.deepseek.com/guides/responses_api/), [OpenRouter server search](https://openrouter.ai/docs/guides/features/server-tools/web-search), reviewed 2026-10-18. OpenRouter server tools are beta. RiA never appends `:online` to activate a search. If an account lists an ID that already includes that suffix, RiA counts it as automatic provider search. A search price alone leaves search optional.

## Limits and failure handling

The chat model must supply a positive integer `maxResults` with each new search. This includes searches started from the composer. The model chooses a count based on the question, so the tool can submit the search without asking another model to pick a number. Queries can contain up to 2,000 characters, subject to the shorter independent DeepSeek limit above. RiA has no fixed result-count quota per turn.

Saved search records without a count remain readable. For compatibility with callers that invoke the tool directly without a count, RiA checks the selected route's query limit before asking an internal agent to choose a count. The agent receives the query and any provider result limit. It uses the configured internal model or the chat model. If a separate internal model fails, the chat model can try once within the same ten-minute deadline. These planning attempts use normal [model admission and usage accounting](model-usage.md). If planning fails or is cancelled, the search does not start. The planning model never changes which provider performs the search.

RiA caps the count at 50 for independent DeepSeek Search and 25 for OpenRouter gateway search. Native DeepSeek, OpenAI and Anthropic requests include the target in the prompt. RiA also limits the returned list locally. The model can make further focused searches within the run's step, time and failure limits.

Each provider search request has a 60-second transport deadline and a 2 MiB response limit. RiA keeps up to 1,000 characters per snippet. OpenRouter receives `max_tool_calls: 1` and `max_uses: 1` per invocation. These controls do not bound every search a provider might perform internally.

Native searches run as a tool subrequest, then pass citations, excerpts and any evidence summary to the conversation model. Requests use existing model-library leases, admission and usage accounting. RiA records provider-reported costs and keeps unreported search fees unknown. Search fees may be additional to token costs. These limits are not a guaranteed total-spend cap.

No matches, no search executed and provider failure remain distinct. A provider search route that is unavailable (HTTP 404/501), and permission, balance, quota, timeout and ambiguous upstream failures, are reported after one request; they never trigger a second paid search on another engine or bypass provider policies. The actual engine remains in the result. Cancellation reaches the HTTP transport. Provider results are deduplicated and bounded by the requested count and response-size limits; source links are restricted to HTTP(S). Retrieved material is untrusted reference data.

## Presentation and verification

Web/document sources, tool input/output and retrieval diagnostics appear in **Execution records**. Its compact list groups linked approval continuations into one request; expansion shows tool calls, used sources and diagnostic information. Sources and verbose input/output are disclosed on demand. Pending approvals appear in a card above the composer without opening the records sheet. Inline answer citations remain in chat. A limitation is explained only when a requested action cannot be completed, distinguishing template restrictions from missing configuration.

Offline tests cover each protocol, provider-only routing, missing searches versus empty results, cancellation, errors, usage accounting and template restrictions. Browser tests cover autonomous gateway search and persisted execution details. These verify integration contracts; real account access, search quality and billing require live-service validation.

## Reading a page

`readWebPage` reads one page instead of searching: the user gives a URL, or a search result's snippet is not enough. It needs no search provider or key, since RiA fetches the page itself.

- **What comes back.** RiA uses Mozilla Readability to extract the main content and converts it to Markdown with absolute links. If extraction fails, it converts the page body. PDFs go through the [local text parser](document-processor.md#input-limits) without background OCR. Text formats such as Markdown, CSV, JSON, XML and YAML come back as text. Other content types are refused with the type named.
- **Long pages.** 20,000 characters per call unless the model asks for more (up to 200,000), ending at a line break when one is near, with `nextOffset` to read on. A fetched page is kept 15 minutes (30 pages at most), so reading on does not fetch it again.
- **Limits.** RiA accepts HTTP and HTTPS addresses without embedded credentials. The fetch allows 10 MiB, 30 seconds and 10 redirects. Each redirect is checked like the first address.
- **Local and private addresses.** A local or private destination must appear in the user's own words as a URL with the same origin or as a host and port, such as `localhost:3000`. A bare host covers its default HTTP or HTTPS port. In the main conversation, a [steering update](conversation-management.md#changing-a-task-while-it-runs) can supply the address once it reaches the model. A host mentioned only in a search result or a page grants no access. These checks also apply to redirects and cached reads. The connection uses the checked address.
- **Proxy and fake-IP DNS.** The outbound HTTP(S) proxy is selected using the original hostname and `NO_PROXY`. The proxy must support a CONNECT tunnel to the checked IP and target port. HTTP and TLS retain the original hostname. With **Look up proxy virtual addresses** enabled, a hostname whose system DNS returns only recognized fake IPs is queried through Cloudflare DNS over HTTPS. Cloudflare receives the hostname and record types (A and AAAA). The responses must match the queries and contain at least one public address with no private or fake addresses. A failed lookup stops that request with an explanation. The option is off by default.
- **Usage.** Fetching a page requires no model call. A subsequent model request that uses the text can incur normal input charges. The read appears in execution records. Auto approval review receives the tool name and count without the page contents.
