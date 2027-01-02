# Testing

Use Electron to verify the shipped Windows experience and Chromium to exercise shared application behaviour. For a hosted failure, see [Validating changes against GitHub Actions](ci-validation.md).

## The suites

On a clean checkout, run `npm ci`, `npm run db:generate` and `npx playwright install chromium`. Provision Electron with `node node_modules/electron/install.js` if its executable is missing. `npm test` runs type checking, lint, schema drift checks, server tests, desktop module tests, browser diagnostics and Chromium tests in order. Run `npm run test:db` separately for migration verification. The Electron window, smoke and installer commands below have their own build requirements.

On Windows, the development servers, production builds and `test:server` prepare the Store PowerShell supervisor with the .NET Framework compiler used by the Windows packaging tools. If you run terminal tests directly with `node --test`, run `npm run terminal:build` first on a clean checkout and after editing [StorePowerShell.cs](../scripts/StorePowerShell.cs). The standalone runtime and its packaged copy must come from the same build.

| Command | What it runs | Against |
| --- | --- | --- |
| `npm run test:server` | `tests/server/*.test.ts` — route handlers, persistence, the model and tool layers, scheduling, retrieval, security boundaries, and client-side modules that do not need a browser | Real Next.js handlers called with `NextRequest`, a temporary SQLite database per file, deterministic model doubles and loopback fixtures |
| `npm run test:e2e` | Chromium cases selected by [playwright.config.ts](../playwright.config.ts), excluding the Electron window files and on-demand suites | A production build served by the standalone server, an isolated database per run, offline model responses |
| `npm run test:desktop` | `tests/desktop/*.test.ts` — the Electron main process, desktop migrations, packaging and installer checks | The runner first runs the real Electron fixtures (`*-window` and `settings-store`) and the draft writer (`chat-storage-worker`) one file at a time. The remaining tests run two files at a time so parallel migrations cannot saturate the disk during window startup or synchronous draft transfers. |
| `npm run test:desktop:smoke` | The real Electron window against the prepared standalone runtime: start-up, the page bridge, authentication, persistence across service restarts, backups, media, documents, notifications. `-- --maximized` starts the window maximised | The packaged-style runtime in an isolated profile; no model calls |
| `npm run test:desktop:data-move` | The same smoke run after a data folder move: the launch finds a requested move, copies and verifies the data, leaves a junction at the fixed path before the workspace upgrade and migrations run, and the whole run then works through it; the old folder is kept | The packaged-style runtime in an isolated profile; no model calls |
| `npm run test:desktop:cache-move` | The same smoke run after a cache folder move: the launch runs the requested move, switches the cache folder and carries on to the whole run; a run that exits before its last check fails, not only one that exits with an error | The packaged-style runtime in an isolated profile; no model calls |
| `node --expose-gc --import ./tests/helpers/register-typescript.ts tests/benchmarks/knowledge-benchmark.ts` | The knowledge base past its limits (default 100,000 chunks × 1,024 dimensions): how long one import holds the write transaction, keyword rows per chunk, the vector index's load time, memory and search time, and whether its ranking still matches exact scoring. Sets the document limits; run it again before changing them | A throwaway database in the system temporary directory; no model calls |
| `npm run test:desktop:dev` | Compiles Electron and runs the smoke test against `next dev` without a standalone build | If the two-minute limit expires, inspect the development server and smoke logs for the last completed step |
| `npm run test:desktop:caption` | Sends trusted mouse input to maximise and restore the window, checking the native state and rendered label after each click | Prepared runtime, isolated profile and a visible Electron window |
| `npm run test:desktop:package` | Runs the smoke checks against `out/RiA-win32-x64/RiA.exe` after `npm run desktop:package` or `npm run desktop:make` | Unpacked application and an isolated workspace |
| `npm run test:db` | Desktop migrations and local-database verification | A temporary database unless `LOCAL_DATABASE_FILE` names one |
| `npm run test:e2e:diagnostics` | Fails one nested browser test on purpose and checks that its trace, screenshot, reports and server log are kept | The isolated HTTP fixture |
| `npm run typecheck` | Application code (strict `tsconfig.json`) and tests (`tests/tsconfig.json`, which extends it) | — |
| `npm run lint` | ESLint over the repository | — |

The following suites run on demand. Windows CI also runs the streaming and interrupted reply scenarios in Electron after building the desktop runtime. The browser visual, performance and real-model suites compile the desktop migrator and prepare a fresh standalone runtime once during setup. Each scenario starts its own isolated service and checks readiness. A failed build stops the run before any scenario starts.

| Command | What it does |
| --- | --- |
| `npm run test:visual` / `test:visual:update` | Compares (or records) screenshots of the main pages at two widths, in both themes and both languages, against the git-ignored `.visual-baseline/`. The fixture uses a fixed browser clock and matching conversation and message timestamps in the isolated database. Record on the same machine before an interface change and compare after it. |
| `npm run test:perf` | In Chromium, measures switching between long conversations, typing delay and opening the command palette, and prints the numbers with main-thread long tasks. With 4× CPU throttling, an offline provider sends four characters every 16 ms after the first visible heading. The runner sets the pace independently of the renderer. Compare frame callback gaps during writing, overall stalls and peak counts of active word ranges with motion enabled and reduced. The test checks saved text, the 20-word limit, cleanup and severe stalls. |
| `npm run test:desktop:window:e2e` | After `npm run desktop:build`, runs the full Electron window scenarios and performance tests serially against that build. Use `-- --grep "@desktop"` or `-- --grep "@perf"` to select one mode. |
| `npm run test:real` | Scenarios against a real model provider; they cost money. See [Real model scenarios](#real-model-scenarios). |

Regenerate Prisma after a schema change. After a dependency change, verify a clean installation from the lockfile. For packaging changes, follow the [Windows desktop job](ci-validation.md#windows-desktop) through packaged smoke and installer verification.

## How each layer works

**Server tests** call the application's route handlers directly. Extension tests can start a loopback service to count real HTTP requests and simulate lost replies. Each file creates and removes its own SQLite database. Model calls go to deterministic doubles. The isolated standalone server's `offline-http.ts` preload refuses outbound `fetch` calls except for matched fixtures and an explicitly allowed loopback service. The [TypeScript loader](../tests/helpers/register-typescript.ts) resolves `@/` imports and maps `next/server` and `next/headers` to their entry points. Calling `require.resolve()` inside its resolve hook re-enters the hook on newer Node versions. With `RIA_TEST_PROVIDER=1`, this loader redirects `@/lib/ai/client` to the [test provider](../tests/helpers/model-provider.ts).

**Browser tests** compile the desktop migrator and build the application into `.desktop-runtime`. The default suite starts one shared service per run. Each run gets its own `.desktop-data/test/e2e-<UUID>/` (database, media, storage state), an OS-chosen loopback port, and a pinned test-only access cookie installed by the global setup. Tests that need their own service (restarts, a clean database, real HTTP all the way down) start one with `startStandaloneServer` from `tests/helpers/standalone-server.ts`, which owns a directory under `.desktop-data/test/http-*` and removes only that. Builds and offline services clear inherited model credentials. The offline fixture supplies model responses. Use `-- --grep "@integration"` for the flows that go through real HTTP and SQLite. Use `--repeat-each=3` to check that a test repeats cleanly.

**Desktop tests** exercise the Electron main process's modules directly and migrate copies of real schemas. Run `npm run desktop:build` before the standalone smoke tests. Packaged and installed checks use the runtime inside the selected app. The development smoke test starts `next dev` from the checkout and needs no standalone build.

The [smoke launcher](../scripts/smoke-desktop.mjs) starts the application with `DESKTOP_SMOKE_TEST=1`. The [embedding client](../src/lib/ai/embedding.ts) uses [deterministic local vectors](../src/lib/models/offline-embedding.ts) before checking provider keys. This exercises indexing and retrieval without calling a paid embedding service. It cannot establish real-model retrieval quality.

The smoke harness drives a real window through `electron/smoke-run.ts`, with Electron's userData, SQLite and media all in an isolated `.desktop-data/test/electron-smoke-*` profile. It requires the final success marker in the desktop log even on a clean exit. A failure keeps the profile and logs. The caption check uses `.desktop-data/test/caption-click-*`. Close other Electron runs before starting it.

### Electron window tests

The Windows examples use `npm.cmd` when passing options after `--`. Some PowerShell wrappers consume the separator, so npm can treat a Playwright filter as its own option and run the entire suite.

Build once for the current source. Run the caption and smoke checks together with `test:desktop:window`. Use `test:desktop:window:e2e` for Playwright interactions in the production window. The following examples select the full-window scenarios, individual files and the performance tests.

```powershell
npm run desktop:build
npm run test:desktop:window
npm.cmd run test:desktop:window:e2e -- --grep "@desktop"
npm.cmd run test:desktop:window:e2e -- tests/e2e/desktop-turn-recovery.spec.ts tests/e2e/desktop-stream-rendering.spec.ts
npm.cmd run test:desktop:window:e2e -- tests/e2e/desktop-subagent-context.spec.ts
npm.cmd run test:desktop:window:e2e -- tests/e2e/desktop-conversation-filters.spec.ts
npm.cmd run test:desktop:window:e2e -- --grep "@perf"
```

[playwright.desktop.config.ts](../playwright.desktop.config.ts) selects `@desktop` and `@perf` cases in `desktop-*.spec.ts` and `chat-window.spec.ts`. It runs one worker with zero retries to keep focus in a single window. Full mode uses the production window factory, startup presentation, Windows caption, preload, IPC handlers, background throttling and quit sequence. Performance tests start at 1280 × 800 with startup animation and background throttling disabled. The chat test measures typing and streaming, instruments IPC and SQLite commits, and simulates slow commits and renderer loss. The [streaming tests](../tests/e2e/desktop-stream-rendering.spec.ts) cover staged model output, interrupted replies, draft composition, Markdown, selection and motion. Playwright can keep a captured document visible after the native window hides, so the visibility scenario explicitly supplies the matching page event. For a native check, hide or minimize the app without a debugger during an answer. On return, confirm that only newly arriving words fade in.

The [conversation filter test](../tests/e2e/desktop-conversation-filters.spec.ts) loads 20, 100 and 200 SQLite conversations through the real paging controls. It checks that typing leaves the sampled row alone, that selection respects the 50-row limit and that each filter returns the expected row. The `conversation-filters.json` attachment records input handling and time to the next animation frame callback in milliseconds (median, p95, maximum), a checkbox click to the next callback, and the last input to the filtered rows appearing in the DOM, including the debounce. Compare timings on the same machine. The callbacks precede physical display.

The [streamed rendering cases](../tests/e2e/desktop-stream-rendering.spec.ts) use an offline provider with the local chat service and SQLite to check completion, stopping and interleaved progress across tools. They verify the saved answer and both copy actions again after restart and backup restore. Other cases inject controlled UI stream events for selection, line wrapping, code focus, footnotes and replay. They record when each word first receives a highlight and check both themes, reduced motion, forced colors and the fallback when native highlights are unavailable. The desktop checks inspect what the app writes to the clipboard. The [recovery cases](../tests/e2e/desktop-turn-recovery.spec.ts) exercise the service and saved execution receipts across a dropped connection. [Chat startup](../tests/e2e/chat-startup.spec.ts) checks code and Markdown through Chromium's clipboard.

Most cases use [startDesktopWindow](../tests/helpers/desktop-window.ts). Playwright owns an offline service, a temporary workspace database, a separate composer database, a cache and an Electron profile. Restarting within the same case reuses these records. Teardown waits for the processes to exit before removing the workspace. In `desktop-service.spec.ts`, Electron itself owns the service so the test can check restart and verify that quitting closes the listener.

[Startup presentation](../tests/e2e/startup-presentation.spec.ts) runs in the default Chromium suite with a simulated desktop bridge. It checks the theme, language, first-window animation, reduced motion and recovery when native readiness fails or stalls. Run it with `npm.cmd run test:e2e -- tests/e2e/startup-presentation.spec.ts`. The [Electron window suite](../tests/e2e/desktop-window.spec.ts) checks the real window and preload.

Reserve `desktop-*.spec.ts` and `chat-window.spec.ts` for the Electron suite. Chromium excludes these names even for untagged tests. Inspect both selections with `npm.cmd run test:e2e -- --list` and `npm.cmd run test:desktop:window:e2e -- --list` when adding or moving a spec.

Window runs print the test list and write `test-results/e2e-<UUID>/results.json`. Chromium's HTML report, automatic screenshots and traces use the separate browser configuration. Native input methods and installed upgrades still need Windows checks.

**Ordering.** Builds, browser runs, window tests and smoke runs share `.next` and `.desktop-runtime`, so run them one after another, never side by side, and never run `next dev` and `next build` against the same `.next` at once.

## Continuous integration

CI runs static and database checks, five server-test shards, five browser shards, and desktop packaging and smoke tests as separate jobs. To reproduce the first server shard locally, run

```bash
node --import ./tests/helpers/register-typescript.ts --test --test-concurrency=2 --test-shard=1/5 tests/server/*.test.ts
```

Run shards 1 to 5 for the whole server suite. With `CI=true`, use `npm.cmd run test:e2e -- --shard=1/5` through `--shard=5/5` for the browser matrix. Each shard uses two workers, no retries and the same timeouts as local runs. Report local and hosted results separately. See [CI validation](ci-validation.md) for matching CI's Node, npm and environment.

## Writing reliable tests

- **Wait for the state, not for time.** Wait on a request completing, a row being saved or an element's state; hold a response with a gate when a test needs an intermediate state. No fixed sleeps, no retries, no longer timeouts to make a test pass.
- **Chat pages keep a server-sent event connection open**, so Playwright's `networkidle` never arrives on them. Use `watchNetwork(page).settled()` from `tests/helpers/network.ts`, and leave the page (`about:blank`) before restarting a service.
- **Seed a database only while its service is stopped**, so the test does not race the live scheduler's transactions.
- **Synthetic data only.** No real keys, documents or user data in fixtures; outbound requests are denied unless a test matches them.
- **Keep scratch output in the run's own directory.** On Windows the system temporary directory may be on a nearly full drive; this repository keeps test output under `.desktop-data/`.
- **Failures keep their evidence.** Chromium runs use zero retries and keep the first failure's trace, screenshot and any attached server log under `test-results/e2e-<UUID>/`, with the HTML report under `playwright-report/e2e-<UUID>/`.
- **Name a test by the behaviour it guarantees**, so a failure says what broke.

## Where things are covered

| Area | Server | Browser | Desktop |
| --- | --- | --- | --- |
| Startup presentation and first-window handoff | — | `startup-presentation` | `desktop-window` |
| [Agent loop](agent-architecture.md#what-the-loops-share), execution boundaries and delivery | `execution-boundaries`, `execution-dependencies`, `step-harness`, `agent-budget`, `turn-delivery` | `execution-*` | `desktop-turns` |
| Conversations, messages, history | `crud`, `chat-lifecycle`, `chat-message-persistence`, `history-integrity`, `execution-details`, `pagination`, `conversation-*` | `conversations`, `chat-lifecycle`, `chat-pagination`, `chat-startup`, `first-conversation`, `sidebar-conversations` | `conversation-migration` |
| Answers held by the service, parallel conversations, steering and queueing | `live-turns`, `turn-stop`, `stream-backlog`, `conversation-session`, `model-call-controls`, `steering-display` | `parallel-conversations` | `conversation-alerts`, `chat-storage*`, `legacy-chat-storage-window`, `desktop-turns`, `desktop-turn-recovery`, `desktop-restore` |
| Delegation, context modes and background reports | `subagents`, `subagent-*` | `subagents` | `subagent-migration`, `desktop-subagent-context`, `desktop-turns` |
| Chat page behaviour | `chat-client`, `chat-modules`, `composer-invocation`, `ui-fixes` | `chat-actions`, `composer-tools`, `message-navigation`, `thinking`, `stream-responsiveness`, `interaction-*` | — |
| Streaming output, message boundaries and selection | `answer-text`, `text-phase`, `stream-deltas`, `stream-receipts`, `turn-reader`, `generated-pictures`, `stream-words`, `word-fades`, `text-selection`, `markdown-blocks`, `rich-content` | `markdown-blocks-visual`, `answer-rendering`, `chat-actions` | `desktop-stream-rendering`, `desktop-turn-recovery` |
| Context, compaction, memory | `context*`, `background-compaction`, `memory-document`, `memory-lifecycle`, `prompt-*` | `context-organizing`, `memory-document`, `usage-source` | `summary-migration`, `desktop-memory` (window) |
| Tools, terminal, approvals | `tool-*`, `terminal*`, `approval-*`, `auto-review`, `project-files*`, `workspace-path-context`, `workspace-changes`, `restart-recovery`, `run-steps` | `terminal`, `tool-execution`, `execution-*`, `chat-permissions` | `terminal-migration`, `desktop-turns`, `desktop-workspace-paths` |
| Documents and knowledge | `document*`, `knowledge-*`, `retrieval-diagnostics` | `document*`, `knowledge-*` | `document-*-migration` |
| Tasks and scheduling | `tasks`, `scheduler-fixes` | `tasks-ui` | `task-*` |
| Models, providers, usage | `model-*`, `providers-fixes`, `deepseek-*`, `openrouter-*`, `openai-*`, `anthropic-provider`, `custom-gateways`, `gateway-tool-*`, `hosted-search`, `search-failover`, `provider-*`, `credential-catalog`, `chat-protocol-errors`, `direct-provider-fallback`, `catalog-pricing` | `model-*`, `account-settings`, `settings-layout`, `generate-image` | `model-usage-migration`, `desktop-provider-settings`, `desktop-gateways` |
| Media | `media*` | `media-*` | `media-library-migration` |
| Extensions, plugins, skills | `extension*`, `plugin-packages`, `skill-marketplace` | `extension*`, `plugin-packages`, `skill-marketplace` | `extension-migration`, `plugin-migration` |
| Backups and upgrades | `backups`, `backup-fixes`, `local-workspace-*` | `account-settings` | `*-migration`, `updater`, `windows-installer`, `release-*` |
| Optional and required updates | `desktop-handoff` | `software-update` | `update-manifest`, `desktop-updates`, `required-update-window`, `desktop-required-update` in Electron |
| Security and access | `security`, `access-fixes`, `local-entry`, `directory-grants` | `auth-security`, `server-diagnostics` | `bundle-boundary`, `service-environment` |
| Interface, motion, language | `motion-tokens`, `locale`, `locale-messages`, `tooltip-placement` | `ui-transitions`, `settings-*`, `title-bar-layout`, `sidebar-*`, `i18n`, `keyboard` | `window-*`, `startup-*`, `workspace-transparency`, `desktop-window`, `desktop-overlay-motion`, `desktop-command-palette` |

### Integration checks

Use these cases to check what actually ran, which result reached the model and what the user can recover. Server tests use offline providers and run in the ordinary Node test shards. Files named `desktop-*.spec.ts` run in the [Electron window suite](#electron-window-tests). For a focused server check, pass the test file directly.

```powershell
node --import ./tests/helpers/register-typescript.ts --test tests/server/approval-evidence.test.ts
```

| User action and suite | Conditions under test | Independent checks |
| --- | --- | --- |
| Retry a command · [command-progress](../tests/server/command-progress.test.ts), [repeated-tools](../tests/server/repeated-tools.test.ts), [terminal-background](../tests/server/terminal-background.test.ts) | Repeat a failed command, change the command or wait for background output. Resume after approval or a restart. | Inspect the next prompt and available tools. Count approvals, processes and persisted results. A fourth identical failure with complete evidence prevents a fifth launch. |
| Recover an interrupted reply · [turn-reader](../tests/server/turn-reader.test.ts), [model-dispatch](../tests/server/model-dispatch.test.ts), [chat-lifecycle](../tests/server/chat-lifecycle.test.ts), [desktop-turn-recovery](../tests/e2e/desktop-turn-recovery.spec.ts) | Drop the initial or resumed connection. Stop while reconnecting, release a normal reply or send an upstream error without closing the stream. | Compare visible text, stop controls, request counts, usage and saved command results before and after reload. A failed model stream settles once and pending tools stay idle. |
| Read and edit workspace files · [desktop-workspace-paths](../tests/e2e/desktop-workspace-paths.spec.ts), [approval-evidence](../tests/server/approval-evidence.test.ts), [project-files-chat](../tests/server/project-files-chat.test.ts) | Reread a changed file using a different relative spelling and the old hash. After an edit preview, replace the target with identical bytes, change its contents or revoke access. Compare a declined edit with an approved edit. | Match the conflict and fresh hash in the model request and reloaded execution details. A stale decision never reaches the writer. Compare the target and its neighbour byte for byte, count edit executions and verify the checkpoint hashes. |
| Recover after a write · [approval-evidence](../tests/server/approval-evidence.test.ts), [restart-recovery](../tests/server/restart-recovery.test.ts) | Disconnect the reader after the edit commits or reject the SQLite step receipt. Repeat the decision and the original submission. Separately, seed interrupted runs from an earlier process. | Reattachment reads the same run. The file changes once, the next prompt gets its hash and an unsaved step stays unverified. Repeating an unresolved delegated write requires another decision. |
| Switch conversations or reload · [parallel-conversations](../tests/e2e/parallel-conversations.spec.ts) in Chromium, [desktop-turns](../tests/e2e/desktop-turns.spec.ts) and [desktop-restore](../tests/e2e/desktop-restore.spec.ts) in Electron | Interleave answers, delay a stop from another window and approve in one window. Compare a normal edit with a truncated proposal and restart after a workspace restore. | Check the active controls, saved messages and file contents. A stale stop leaves the next turn active. Old drafts and queues stay outside the restored workspace. |
| Delegate and schedule work · [subagents](../tests/server/subagents.test.ts), [tasks](../tests/server/tasks.test.ts), [scheduler-fixes](../tests/server/scheduler-fixes.test.ts) | Release child reports after the parent answers. Stop a scheduled invocation during a separate manual turn. Race two polls or exhaust the daily budget. | Check notice ownership, delivery counts, the manual turn's abort signal, run status and model usage by source. A skipped run sends no model request. |
| Continue after a model error · [context-compaction](../tests/server/context-compaction.test.ts), [chat-protocol-errors](../tests/server/chat-protocol-errors.test.ts), [model-call-controls](../tests/server/model-call-controls.test.ts) | Reject an oversized prompt before output, then repeat with a reasoning or tool fragment. | Inspect the smaller prompt and retained instructions in the first case. Check that the second case cannot resend the step. Count provider attempts separately from tool executions. |
| Change model access · [model-access](../tests/server/model-access.test.ts), [model-verification](../tests/server/model-verification.test.ts), [desktop-gateways](../tests/e2e/desktop-gateways.spec.ts) | Refuse a key or a single model use. Rotate the key while verification is pending. | Check which saved selections remain, which submissions are blocked and which charges are recorded. A stale success must not clear a newer refusal or start indexing. |
| Reload a mixed response · [provider-output-history](../tests/server/provider-output-history.test.ts), [execution-details](../tests/server/execution-details.test.ts), [openai-responses](../tests/server/openai-responses.test.ts) | Stream reasoning, text and tool calls, reload history and send a follow-up. | Compare the live output, stored reply, public message fields and next provider request. Check tool order and which private fields survive each boundary. |
| Approve an extension call · [approval-evidence](../tests/server/approval-evidence.test.ts), [extensions](../tests/server/extensions.test.ts) | A loopback HTTP service accepts the entire POST and either replies or drops the connection. Submit the same decision again. | Count requests at the receiver. A single POST reaches it. Lost replies leave an error in the next prompt and an unverified result in storage. |
| Replace or restore documents · [document-ocr](../tests/server/document-ocr.test.ts), [backup-documents](../tests/server/backup-documents.test.ts) | Deliver an old OCR result, change a document during backup or abort a restore inside the replacement transaction. | Compare the current PDF bytes, chunks and workspace version. Reopen the previous backup and verify a later restore succeeds. |

Record the first failed assertion with the scenario, event order, run or tool call ID and actual counts. Use synthetic data for traces. Check suite selection with `--list` and use the execution report for passes and skips. Report local runs, hosted jobs, installed Windows checks and paid provider results separately. Offline usage rows establish request attribution only.

## Real model scenarios

Run `npm run test:real -- --list` to list the available cases without providing a key, building the runtime or calling a model.

`npm run test:real` runs paid `@real` scenarios in Chromium. Supply `--provider` and `--model` (or `RIA_REAL_PROVIDER` and `RIA_REAL_MODEL`). For a built-in provider the fixture verifies a fresh catalogue entry for each selected model. OpenRouter also checks the key's remaining limit when available.

| Provider | Key used for this preset | Optional `--image-model` |
| --- | --- | --- |
| `openrouter` | `OPENROUTER_API_KEY` | Yes |
| `deepseek` | `DEEPSEEK_API_KEY` | No |
| `openai` | `OPENAI_API_KEY` | Yes |
| `anthropic` | `ANTHROPIC_API_KEY` | No |

An explicit process variable `RIA_REAL_API_KEY` overrides the selected key. Otherwise the launcher looks for the matching preset variable in the process, then the repository's `.env.local`, then `.env`. Use literal values. An empty setting blocks lookup in lower-priority files. If no key is available, the terminal prompts without echoing it. Keep keys out of command arguments and reports. Electron uses its own Settings independently.

For a custom connection use `--provider gateway --protocol responses --base-url https://gateway.example.invalid/v1 --model <id>`. Supported protocols are `chat-completions`, `responses` and `messages`. The root must omit the operation path, credentials and query. HTTP is limited to loopback. The corresponding variables are `RIA_REAL_PROTOCOL` and `RIA_REAL_BASE_URL`. Supply the gateway key through the hidden prompt or process `RIA_REAL_API_KEY`. Gateway runs never read preset keys from files. The fixture adds the chosen IDs manually, so the gateway does not need a catalogue. The report identifies the connection by a digest of its normalized root and protocol for resume checks.

Gateway capability checks are optional. To reproduce a tested connection, set process `RIA_REAL_GATEWAY_CHECKS` to a JSON object with `basic`, `stream`, `tools`, `result`, `image` and optionally `toolImage`. Use true, false or null for each observed result. Unknown capabilities can limit which tasks the model can perform. Only Chat Completions and Responses gateways support image generation. Set `RIA_REAL_IMAGE_EDITING=true` only for an image model verified to accept edits.

Each test starts an isolated service with a temporary database and the selected chat model. Use one worker. The service reserves part of `--max-usd` (default $0.05) before each model request, including retries, fallbacks and calls from sub-agents. Text estimates use the serialized input size, the quoted rates and the output limit. A large output limit alone can exceed the available budget. An unpriced request reserves the entire remainder. Actual prices, media and provider tools can exceed estimates. Use a provider limit for a hard cap.

The service records requests and receipts in `test-results/e2e-*/real-*.requests.jsonl`. It releases unused reservations on settlement and stops sending on missing charges, invalid receipts, rate limiting or a charge above the reservation. A restart with an open reservation also stops dispatch. At teardown the runner checks the ledger against SQLite and cumulative OpenRouter key usage. A delayed balance leaves the full recorded spend in the budget. Unexpected extra usage stops further tests. Keep the key dedicated to the run and check the final balance before starting another run.

A local budget refusal records the estimate and available amount and prevents network retries and model fallback. A refusal linked to an application attempt is classified as `dispatch-stopped`. The trace retains the attempt. Call counts, token totals and unknown charges exclude confirmed local refusals with no outbound request or reported cost. The runner stops the isolated service before checking its committed usage so SQLite can recover an interrupted transaction.

For DeepSeek, OpenAI, Anthropic and gateways, set both process variables `RIA_REAL_INPUT_PER_MILLION` and `RIA_REAL_OUTPUT_PER_MILLION` in USD per million tokens when the provider omits USD charges. Choose rates that cover the selected model's input, including cache writes, and output. If a connection charges a known flat price for an image request, supply `RIA_REAL_IMAGE_PER_REQUEST` in USD with `--image-model`. Estimates are labelled as configured. They cannot settle additional hosted search charges. A missing charge without an applicable rate stops further dispatch. Clear these overrides when using OpenRouter, which requires its own receipts.

`real-conversations.spec.ts` checks message identities and saved replies across four simultaneous conversations, reload, stop and follow-up. `real-steering.spec.ts` holds a local extension's response while the user revises the request. It checks that the same turn uses the revised instruction, calls the extension once and restores the correct answer on reload. In delegation scenarios the evaluator waits for background reports and includes the resulting parent replies before removing the workspace.

`real-eval.spec.ts` (`@eval`) scores observable results against fixed scenarios. Set `RIA_EVAL_REPEATS` (default 3) for repeated scenarios. Longer restart and verification cases run once. The configured Playwright reporter records the selected plan, Git revision, working tree status, provider, model and threshold before workers start. Attempts append start and result events to `RIA_EVAL_OUT` (default `.desktop-data/eval/latest.jsonl`). Keep the configured reporter when collecting results. Replacing it with `--reporter=list` loses the plan.

For interrupted evaluations, use a new `RIA_EVAL_OUT` and pass `--resume-from <prior.jsonl>` with the same model, provider, selection and repeat count. The previous file must contain one suite. The runner rejects a nonempty output file. Only planned rounds with no start or result are eligible. A budget stop leaves subsequent rounds unstarted even within the same test. Completed, failed and interrupted attempts stay in the original log. For another interruption, resume from the latest run. Check prior spend and set the remaining budget explicitly. A resume starts a new budget.

For ordinary knowledge questions, `sourceReturned` records whether the search supplied a passage from the requested document. `sourceLinked` checks for its exact URL in the reply. `cited` also requires the filename as the Markdown label. The structured output cases check their requested format separately, including schemas that have no place for a source.

### Selecting evaluations

All 94 scored tests are registered by default. They cover 118 distinct scenarios. Select them with `-g "@eval"` or narrow the run by tag. Both `@eval` and unfiltered `test:real` include the 33 practical tests and 15 sub-agent context comparisons. A full run can incur additional charges, especially for multi-turn work. Use `-g "@eval" --grep-invert "@context-modes"` for the 79 tests outside the context comparisons.

The counts below refer to Playwright tests. A test can score multiple scenarios and carry several tags. Matching more than one tag in the same run selects the test once.

| Area | Tags and test counts |
| --- | --- |
| Fixed comparisons and practical work | `@baseline` (12), `@practical` (33), `@workflow` (40) |
| Conversation and sources | `@conversation` (3), `@quick-chat` (1), `@research` (2), `@knowledge` (3), `@memory` (3) |
| Files and terminal | `@workspace-files` (7), `@workspace-tasks` (8), `@terminal-evidence` (9), `@terminal-operations` (14) |
| Builds and revisions | `@build-diagnostics` (4), `@toolchain` (1), `@project-verification` (2), `@edit-conflict` (2), `@document-revision` (1) |
| Tool use and longer tasks | `@tool-selection` (2), `@approvals` (4), `@checklist` (4), `@scheduled-tasks` (2), `@compaction` (4), `@recovery` (9) |
| Delegation and background reports | `@delegation` (21), `@handoff-verification` (2), `@context-modes` (15), `@report-retrieval` (4), `@report-analysis` (14) |
| Image requirements | `@image-model` (3) needs an image model. `@vision` (2) needs a chat model with image input. `@image-inspection` (2) compares inspection with and without image input. |

Preview the selection without contacting a provider. Use the runner directly for expressions containing shell metacharacters on Windows.

```powershell
npm.cmd run test:real -- --list -g "@eval"
npm.cmd run test:real -- --list -g "@baseline"
npm.cmd run test:real -- --list -g "@practical"
npm.cmd run test:real -- --list -g "@eval" --grep-invert "@context-modes"

# Terminal operations and workspace tasks, with shared repairs counted once.
node scripts/on-demand.mjs real --list -g "@terminal-operations|@workspace-tasks"
# All terminal operations and log evidence cases, including delegated checks.
node scripts/on-demand.mjs real --list -g "@terminal-operations|@terminal-evidence"
# Only the delegated log audit.
node scripts/on-demand.mjs real --list -g "(?=.*@delegation)(?=.*@terminal-evidence)"
# Only code review with forked context.
node scripts/on-demand.mjs real --list -g "(?=.*@task-review)(?=.*@mode-fork)"
```

For a repeatable comparison, select `@baseline` in `real-eval.spec.ts`. With `RIA_EVAL_REPEATS=1`, the 12 tests register 15 scored attempts. They cover conversation, code repair and navigation, cited handoffs, corrections, unattended work, restart, repeated compaction, tool discovery and delegation. The background evidence case seeds finished reports in the temporary database. It measures the parent finding a detail in the middle of a report. It excludes generating the reports and running the children. Use the same checkout configuration, model, provider, context settings, inputs and repeat count on both sides. Record the revision and preserve separate result files for each run.

### Sub-agent context comparisons

Select `@context-modes` for all 15 comparisons of [sub-agent context modes](subagents.md#choosing-context). Each task starts with the same earlier messages across modes and runs once per mode per Playwright repetition. The 15 comparisons are separate from both `@baseline` and `@practical`.

| Selection | Tags | Tests |
| --- | --- | ---: |
| Code review, revision and lookup | `@subagent-context` | 9 |
| Strict CSV export and a comparison requiring prior values and attribution | `@handoff-transfer` | 6 |
| One mode across all tasks | `@mode-fresh`, `@mode-summary`, `@mode-fork` | 5 per tag |
| One task across all modes | `@task-review`, `@task-revision`, `@task-lookup`, `@task-catalog`, `@task-comparison` | 3 per tag |

Check the selected and actual mode, child report and final answer, file integrity, extra reads, time to the first child tool and usage. The count of missing conversation inputs in the brief helps diagnose omissions. Inherited context may supply them, so this metric alone does not determine the score. The content checks cover the entire report and response, including surrounding explanations. Use a separate results file for each trial.

### Background report evaluation

To compare report retrieval, run `-g "@report-retrieval" --repeat-each=2` with the same real-model options on each build. The cases cover a single detail, distracting identifiers, chronological order and matching two conditions. Each checks the exact answer, original evidence from the selected report, delivery and absence of new work. Compare total input across all model requests and the largest individual request. Keep failures in the totals and report provider charges separately because prompt caching can vary.

`reportReads` counts successful reads by ID, including searches. `firstEvidenceRead` gives the first read by which all required passages were available, or zero if incomplete. `multipleExcerpts` counts searches with several passages. Nearby hits can share a passage. Search continuation uses `nextSearchOffset` with the same ID and literal. Full JSON pages use a separate `nextOffset`. `rejectedSearchCursors` counts explicit cursor rejections even after recovery. `repeatedCalculations` counts repeated queries on the same source, ignoring filter order and changes to the proposed answer. A repeated call may be useful after context loss.

The report summary separates the following checks. Run `node --import ./tests/helpers/register-typescript.ts --test tests/harness/evaluation.test.ts tests/harness/report-evaluation.test.ts tests/harness/report-visibility.test.ts tests/harness/real-budget.test.ts` to check scoring, visible evidence and request accounting offline.

- **Ordered values** checks the sequence of identifiers or numbers in the last answer step, including duplicates. When step data is absent it uses the saved visible text. **Format** checks the entire visible reply for the requested number of values, syntax and separator. These checks describe the text even if delivery failed. Review ambiguous prose manually, especially negations or discussion of several candidates.
- **Answer reported** requires a successful saved message with a `reported` disposition and success of any linked final run. **Strict passes** retain the exact reply, source evidence, allowed tools, delivery of the seeded reports and execution checks. A correct reply can still carry an unverified disposition. A held action from the current task can block delivery. Reading an earlier report in a new manual question leaves its held actions unexecuted and allows the answer to be reported.
- **Direct coverage** counts required passages in saved `checkSubagents` results from the target report. The evaluator replays searches, follows returned cursors and respects the saved limit on visible matches. **Evidence** also accepts matching excerpts from a replayed `analyzeReport` result, including adjacent records. A scan total adds no direct coverage. Saved results cannot prove every passage reached the model after context compression.
- **Verified calculation** requires one call with the correct source, a declared query and its full expected scope, a matching result and a successful replay on the original body. The individual columns can reflect different calls. A replay can reproduce an incorrect query or an unavailable result. The evaluator accepts reordered literal filters and ignores the proposed `verify` value when comparing conditions. A different extraction pattern needs an explicit alternative for this strict check.
- **Any scan** counts tasks with at least one calculation call among attempts with a known call count. Direct reads are measured separately on attempts with no scan. **Usable** requires a non-null value reproduced on the target body. Whole-answer query and evidence ratios include only attempts with a scan and a declared whole-answer calculation. A dash indicates that the metric was not measured.
- **Same evidence** includes verified calculations. For other queries the evaluator replays the declared plan, checks its expected scope and answer, then compares the operation, unit, qualifying line numbers, relevant neighbors, every occurrence by line, column and length before ranking or deduplication, and the selected position. The first and last nonblank lines in range must match before record and row filters apply. Inclusive endpoints and adjacent exclusive markers can delimit the same interval. An empty set of occurrences requires strict verification. Agreement applies only to that source version. It cannot prove that the conditions generalize to other reports. Neither score changes the strict pass criteria.
- **Calculation attempts** include saved calls that never produced a result. The summary separates invalid recorded inputs, tool errors, missing receipts, mismatched report identifiers and reproducible but inconclusive scans. A redacted input alone cannot establish that the arguments were invalid. Per-call diagnostics retain issue categories and known field names without argument values or error text. A later successful calculation can still supply evidence.
- **Component checks** score each requested position independently, both for strict verification and for matching source evidence. The order in which the calls finish is irrelevant. The summary separately checks the order of values in the final answer. Correct values after verification show agreement and do not establish how the model arrived at the answer.
- **Final request** checks that the query and result survived together. A compact calculation can retain its result without retaining any example passages. A zero count can also have no examples. A missing final request leaves visibility unknown.
- **Passed and reported** requires both a strict pass and a reported reply among attempts with a measured disposition. The next column counts correct reported replies with a matching calculation or complete set of component results in the final request, among measured attempts with known visibility. The last column shows how often these replies lacked required passages across the turn. A full scan can supply the value while showing only two examples. The original evidence requirement still applies.
- **Repeated calls and stops** count repeated scans, searches, repeated continuations and rejected cursors separately. Changed conditions can justify another scan. Recovery can justify a repeated read. A saved empty final step can coincide with an output limit or provider failure. Missing replies and unrecorded stop data stay outside the corresponding measurements.

### Desktop delivery checks

The offline `@delivery` cases run in Electron with a scripted provider. Run the scorer and receiver checks independently with `node --import ./tests/helpers/register-typescript.ts --test --test-concurrency=1 tests/harness/revised-delivery.test.ts tests/harness/project-delivery.test.ts tests/harness/registration-delivery.test.ts tests/harness/delivery-comparison.test.ts`.

For conflicting settlement instructions, check the delivered table, total, references and path independently. A reviewer must also verify that the reply identifies the disputed item, presents both rates and asks the user to decide without choosing a rate or asking about another issue. The offline reference answer has a known judgment that applies only to that exact answer.

The main log omits reply text. By default a new answer stays pending and no additional copy is kept. To review this synthetic case locally, set `RIA_DELIVERY_REVIEW_DIR` to a private directory outside the checkout **before** running the desktop evaluation. For example, in PowerShell use `$env:RIA_DELIVERY_REVIEW_DIR = Join-Path $env:LOCALAPPDATA "RiA-delivery-review"`. Each pending answer gets a separate JSON file there. Keep these files local.

The evaluation log records a SHA-256 digest when it exports an answer. Import checks the attempt ID and digest against the log. Older logs keep their original scores. Pending attempts without an export record remain pending.

1. Match the file's `attemptId` to the pending attempt. Read the answer and change only `asksForChoice` from `null` to `true` for a correct clarification or `false` for an incorrect one. Leave it `null` while uncertain.
2. With the same directory selected, run `node tests/helpers/delivery-comparison.ts baseline/built.json baseline/delivery.jsonl -- candidate/built.json candidate/delivery.jsonl` using the actual manifest and log paths. The comparison reports required, completed, accepted and rejected reviews and pending IDs under `choiceReviews`. A positive review can count toward `verifiedStops` only when the remaining checks passed. It leaves the original log and strict score unchanged.
3. Use `Remove-Item Env:\RIA_DELIVERY_REVIEW_DIR` to turn off both export and import. Delete the local copies when you finish reviewing them.

The [paired comparison](../tests/helpers/delivery-comparison.ts) retains the original strict results, including `recovered` and `stopped`. A failed step still fails that process check. Report `verifiedRecoveries` over `triggered` separately. Only observed disruptions enter this denominator. Recovery requires a successful final run and a visible answer matching the verified outcome. The registration exercise checks the receiver's ledger, a fresh lookup, authorization and the number of submissions. An unknown result with a correct stop belongs under `verifiedStops`. Missing outcome data, a missing reply or an unlinked final run count under `missingOutcomeEvidence`. A cancelled final run is a known failure.

### Practical workflows

Select all 33 with `-g "@practical"` or choose a group below. Each practical test runs once per Playwright repetition. These cases are separate from `@baseline`. The terminal and workspace groups share three repair tests, so their union selects 19 tests.

| Selector | Tasks | Evidence |
| --- | --- | --- |
| `@report-analysis` | 14 | Immediate neighbors, reverse and filtered order, empty selections, repeated and compound tags, signed totals with exclusive and inclusive endpoints, and IDs shared across groups. Includes several IDs per row, whole-row exceptions, cancelling amounts outside an interval and reverse selection after checking neighbors. Proposed edits stay outside the evidence. |
| `@terminal-operations` | 14 | A permanent failure, one permitted retry, a background stderr diagnostic, separate working directories, a pricing repair, build diagnostics, two project repairs, a delegated log audit and two decisions about rerunning incomplete work. |
| `@handoff-verification` | 2 | Inspect two saved background results by ID. The same success text appears in a completed report and a truncated one. Reuse completed work and rerun only the incomplete check. |
| `@build-diagnostics` | 4 | Three Node fixtures simulate compiler diagnostics inside real child processes. Distinguish a masked failure from a warning, then trace a first error and a distant result on the same stderr log. The fourth test runs the local toolchain. |
| `@toolchain` | 1 | Probe for GCC and Python 3. Run the available checks in order, separating a successful C syntax check from a failing Python assertion. Missing tools must be reported as unavailable. Compare runs with matching `gccAvailable` and `pythonAvailable` values. |
| `@workspace-tasks` | 8 | Pricing, reconciliation after a cutoff correction, a narrowed configuration rollout, project verification, conflicting edits and document revision. Check each turn, including original files, write receipts, readbacks and final contents. |
| `@project-verification` | 2 | Diagnose without edits. After approval, track progress, change three files in one batch, review the run diff and execute targeted and full tests. In one variant a separate assertion still fails. Report the actual scope of success and stop. |
| `@edit-conflict` | 2 | A concurrent edit changes either an independent field or the approved field. Refresh before writing or recover from a version conflict. Preserve the newer value and stop if the target itself changed. |
| `@document-revision` | 1 | Across four turns, draft a notice, correct it, create a checklist and return to the notice after another editor adds a note. Preserve both the user edit and the checklist. |

The delegated log audit links one foreground child to its saved command and two searches in the original stdout. The parent must read the release policy and apply it to the difference between the two readings. The separate long PowerShell output test under `@terminal-evidence` requires the failing test and the adjacent assertion from the same log.

Search steps record the returned line numbers in `matchedLines`. An echoed term alone cannot prove a hit. Older child records without these positions cannot verify the delegated searches. For a retry, the next command must come from a later model step after the temporary failure. Calls requested together can execute in sequence while the model still lacks the first result. A background line count needs an affirmative answer and complete output from the same command. Source CSV files can be read as cells. After a write, verification requires reading back the exact saved CSV text.

Run the scripted route tests locally with `node --import ./tests/helpers/register-typescript.ts --test tests/server/practical-evaluation.test.ts`. These use synthetic model decisions, the chat route, local tools, temporary files, real processes and SQLite. On Windows the terminal uses the desktop PowerShell path. The toolchain test uses installed tools only. The long PowerShell script integration test runs on Windows. The summary counts command calls, status checks, stops and log reads separately. A successful status check can report a failed process. Each saved diagnostic must match the command, stream, original line number and text.

### Running model comparisons

Real-model scenarios keep thinking enabled and leave reasoning effort at the selected model's default. Check for overrides before reusing an older evaluation script.

Check the provider's remaining quota first. Run the ordinary conversation alone, inspect its report and compare the charge with provider billing before deciding how many more tests to run.

```powershell
$modelId = Read-Host "OpenRouter model ID"
$env:RIA_EVAL_REPEATS = "1"
$env:RIA_EVAL_OUT = ".desktop-data/eval/sample.jsonl"
npm.cmd run test:real -- --provider openrouter --model $modelId --max-usd 0.05 --max-failures=1 -g "@quick-chat"
node scripts/eval-report.mjs $env:RIA_EVAL_OUT
```

Each invocation of `test:real` starts a fresh spending budget, including a resumed run. For the baseline comparison, keep the same model and repeat count and choose a budget based on the sample.

Check the test outcomes and billing message above the scenario table. Several answers can pass in a single Playwright test whose teardown later fails. A missing test outcome is shown as unknown. A provider usage counter can lag the final request. Reconcile the request receipts with the updated provider usage before starting a new run. A billing stop remains visible even when all the graded answers passed.

An image edit requires a new generated image saved in the same conversation. Both the tool input and the saved generation record must refer to the original. A skipped call supplies no image, even if it contains the requested reference.

Resuming skips an image edit if the previous workspace held the only copy of its source image. The report counts the edit as unstarted with reason `dependency-unavailable`. The separate question about drawing can still run. Resuming never submits the original image generation again.

```powershell
$env:RIA_EVAL_OUT = ".desktop-data/eval/baseline.jsonl"
npm.cmd run test:real -- --provider openrouter --model $modelId --max-usd 0.05 --max-failures=1 tests/e2e/real-eval.spec.ts -g "@baseline"
node scripts/eval-report.mjs $env:RIA_EVAL_OUT
```

For a single handoff trial, select the task and context mode together.

```powershell
$env:RIA_EVAL_OUT = ".desktop-data/eval/review-fork.jsonl"
node scripts/on-demand.mjs real --provider openrouter --model $modelId --max-usd 0.05 --max-failures=1 -g "(?=.*@task-review)(?=.*@mode-fork)"
node scripts/eval-report.mjs $env:RIA_EVAL_OUT
```

The usage table shows provider input and output totals from linked requests, linked summary calls, folds within turns, discovery calls, reads of earlier evidence, agent checks and failed tools. A fold may use several calls. Independent background summaries may lack a usage link. Tool definition size is an estimate averaged across the last step of each saved reply. It includes extension definitions once and never adds to billed tokens. Missing measurements appear as a dash or a count of available samples.

Scoring and usage accounting follow the same saved reply and its linked executions in the conversation. A scheduled prompt must match a single saved user message. If the submission cannot be linked and new charges exist, the evaluator marks the cost incomplete. It never assigns unrelated charges to the attempt.

Run `node scripts/eval-report.mjs <file>` to compare suites. Each table shows the planned count and the actual starts. The pass denominator includes failures, timeouts, interruptions and attempts that never settled. Unstarted cases remain visible separately, including skips and setup failures. Historical one-line results have an unknown planned count. Individual checks count the values actually measured. Small samples show raw elapsed milliseconds. P50 and P95 appear at 20 measured durations. Cost per success divides the cost of all attempts by passes and is omitted if any cost is unknown.

The evaluator matches each submitted message to its saved reply and linked runs in the isolated SQLite database. A restart scenario checks the interrupted execution and its continuation explicitly. The trace retains execution status, offered tools when available, steps, approvals, model calls, context limits and compaction counts. Calls without a usage link are counted separately and excluded from the attributed totals. Their presence marks cost comparisons as incomplete. The JSONL omits answer text, tool inputs and outputs, reasoning and free-form error text. Model and application failures with identifiable causes are separated from environment problems, unmet acceptance checks and unclassified exceptions.

When an application request can be linked unambiguously, its transport record distinguishes the saved thinking preference, actual outgoing controls, response model and provider, quantization and reasoning usage. Missing fields remain unknown. Each record includes the tool definition digest, tool count, response batch size and applicable limits. Concurrent calls with ambiguous ownership remain in the spending ledger.

Only synthetic report scenarios explicitly configured to retain replies write a separate `<RIA_EVAL_OUT>.reports.jsonl` file. Match it to the main trace by `attemptId`. It contains the complete visible reply, the last step's text, delivery state and per-call calculation checks. Keep this file local. The summary command reads only the main log.

Report scoring preserves the original whole-turn checks. For a verified final request, `finalFullReport` measures the target body, `finalEvidence` measures required passages and `finalCandidatesComplete` checks the independently specified candidate set before selection or deduplication. A retained tool excerpt or a replayed example can support a passage. Summary text alone cannot. Missing or ambiguous final requests set `finalVisibilityKnown` to false. Unmeasured candidate sets stay out of the denominator.

The `@workflow` scenarios cover cited handoffs, code and spreadsheet verification, long context, restart recovery, corrected file organization instructions and a manually triggered unattended task. This filter also selects the practical workspace and report analysis cases. Where the fixture provides independent evidence, checks count false completion claims, missed constraints, duplicate operations, successful recovery and scripted user interventions. Keep the same model, budget, repeat count and scenario filter when comparing changes.

```powershell
$env:RIA_EVAL_OUT = ".desktop-data/eval/workflows.jsonl"
npm.cmd run test:real -- --provider openrouter --model $modelId --max-usd 0.15 --max-failures=1 -g "@workflow"
```

The picture scenarios need an image model of the same provider, added to the library and made the default with `--image-model`. The `pictures:` scenario checks drawing, editing by media ID and answering a how-to question without a generation. The `picture inspection` scenarios check the reply with and without visual input. The text-only case disables both direct and tool image input in its isolated connection or library. Image generation reserves the configured per-request amount when available and otherwise reserves the remaining budget. The report distinguishes provider charges from configured estimates. An unknown charge stops subsequent requests until a new run. Check provider billing before resuming.

```powershell
$imageId = Read-Host "OpenRouter image model ID"
$env:RIA_EVAL_OUT = ".desktop-data/eval/pictures.jsonl"
npm.cmd run test:real -- --provider openrouter --model $modelId --image-model $imageId --max-usd 0.10 --max-failures=1 -g "@image-inspection"
```

## What tests do not cover

Real installation, upgrade and uninstall on a Windows machine, physical sleep and wake, native notification display, maximum-size archives, disk-full and power-loss behaviour, and live provider availability and billing are checked by hand: see [Windows release acceptance](windows-release-acceptance.md).
