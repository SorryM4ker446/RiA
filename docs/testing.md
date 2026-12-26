# Testing

How the tests are organised, how to run them, and the rules that keep them reliable. What an individual test checks is said in the test itself (its name and comments); this page does not repeat it. For investigating a GitHub Actions run, see [Validating changes against GitHub Actions](ci-validation.md).

## The suites

| Command | What it runs | Against |
| --- | --- | --- |
| `npm run test:server` | `tests/server/*.test.ts` — route handlers, persistence, the model and tool layers, scheduling, retrieval, security boundaries, and client-side modules that do not need a browser | Real Next.js handlers called with `NextRequest`, a temporary SQLite database per file, deterministic model doubles; no network |
| `npm run test:e2e` | `tests/e2e/*.spec.ts` — the application in Chromium, end to end | A production build served by the standalone server, an isolated database per run, offline model responses |
| `npm run test:desktop` | `tests/desktop/*.test.ts` — the Electron main process's parts, desktop migrations, packaging and installer checks | Node's test runner and SQLite; Electron where a test needs it |
| `npm run test:desktop:smoke` | The real Electron window against the prepared standalone runtime: start-up, the page bridge, authentication, persistence across service restarts, backups, media, documents, notifications. `-- --maximized` starts the window maximised | The packaged-style runtime in an isolated profile; no model calls |
| `npm run test:desktop:data-move` | The same smoke run after a data folder move: the launch finds a requested move, copies and verifies the data, leaves a junction at the fixed path before the workspace upgrade and migrations run, and the whole run then works through it; the old folder is kept | The packaged-style runtime in an isolated profile; no model calls |
| `npm run test:desktop:cache-move` | The same smoke run after a cache folder move: the launch runs the requested move, switches the cache folder and carries on to the whole run; a run that exits before its last check fails, not only one that exits with an error | The packaged-style runtime in an isolated profile; no model calls |
| `node --expose-gc --import ./tests/helpers/register-typescript.ts tests/benchmarks/knowledge-benchmark.ts` | The knowledge base past its limits (default 100,000 chunks × 1,024 dimensions): how long one import holds the write transaction, keyword rows per chunk, the vector index's load time, memory and search time, and whether its ranking still matches exact scoring. Sets the document limits; run it again before changing them | A throwaway database in the system temporary directory; no model calls |
| `npm run test:desktop:dev` | The same smoke run against `next dev` | Slow on first compile; it can exceed the smoke run's two-minute limit on a busy machine, which is not a failure of the code |
| `npm run test:db` | Desktop migrations and local-database verification | A temporary database unless `LOCAL_DATABASE_FILE` names one |
| `npm run test:e2e:diagnostics` | Fails one nested browser test on purpose and checks that its trace, screenshot, reports and server log are kept | The isolated HTTP fixture |
| `npm run typecheck` | Application code (strict `tsconfig.json`) and tests (`tests/tsconfig.json`, which extends it) | — |
| `npm run lint` | ESLint over the repository | — |

The following suites run on demand outside the ordinary test and CI runs.

| Command | What it does |
| --- | --- |
| `npm run test:visual` / `test:visual:update` | Compares (or records) screenshots of the main pages, at two widths, in both themes and both languages, against the git-ignored `.visual-baseline/`. Machine-specific: record before an interface change, compare after it. |
| `npm run test:perf` | In Chromium, measures switching between long conversations, typing delay and opening the command palette, and prints the numbers with main-thread long tasks. Only a gross regression fails it. |
| `npm run test:desktop:window:e2e` | After `npm run desktop:build`, runs the full Electron window scenarios and the chat performance test serially against that build. Use `-- --grep "@desktop"` or `-- --grep "@perf"` to select one mode. |
| `npm run test:real` | Scenarios against a real model provider; they cost money. See [Real model scenarios](#real-model-scenarios). |

Before accepting a change, run lint, the type check, the server suite, the browser suite and a production build. When the database schema changes, regenerate Prisma first (`npm run db:generate`) and run the desktop suite too. After a dependency change, check a clean install (`npm ci`) from the committed lockfile: a working `node_modules` does not show that the lockfile installs.

## How each layer works

**Server tests** call the application's own route handlers; no HTTP server runs. Each file creates and removes its own SQLite database. Model calls go to deterministic doubles, and the `offline-http.ts` preload refuses any outbound `fetch` that a test has not matched. The TypeScript loader (`tests/helpers/register-typescript.ts`) resolves `@/` imports and maps `next/server` and `next/headers` to their entry points; it must not call `require.resolve()` inside its resolve hook, which re-enters the hook on newer Node versions. The application has no test switch of its own.

**Browser tests** build the application, prepare `.desktop-runtime` and start the standalone server once per run. Each run gets its own `.desktop-data/test/e2e-<UUID>/` (database, media, storage state), an OS-chosen loopback port, and a pinned test-only access cookie installed by the global setup. Tests that need their own service (restarts, a clean database, real HTTP all the way down) start one with `startStandaloneServer` from `tests/helpers/standalone-server.ts`, which owns a directory under `.desktop-data/test/http-*` and removes only that. Provider keys are blank and model responses come from the offline fixture (`configureOfflineModels`). Tags select subsets: `-- --grep "@integration"` runs the flows that go through real HTTP and SQLite; `--repeat-each=3` checks a test repeats cleanly.

**Desktop tests** exercise the Electron main process's modules directly and migrate copies of real schemas. The smoke runs drive a real window through `electron/smoke-run.ts`, with Electron's userData, SQLite and media all in an isolated `.desktop-data/test/electron-smoke-*` profile; a failure keeps that profile and its logs. Electron must already be installed: the smoke run never downloads it.

**Window tests** use the production window factory, preload, IPC handlers and quit sequence. Playwright owns a separate offline service and removes its temporary database, cache and Electron profile after the processes exit. Full mode uses the normal startup presentation, Windows caption and background throttling. The performance test starts at 1280 × 800 with the startup animation and background throttling disabled. Only that test instruments IPC and SQLite commits and simulates slow commits and renderer loss. Native input methods and installed upgrades still need separate Windows checks.

**Ordering.** Builds, browser runs, window tests and smoke runs share `.next` and `.desktop-runtime`, so run them one after another, never side by side, and never run `next dev` and `next build` against the same `.next` at once.

## Continuous integration

CI runs static and database checks, four server-test shards, five browser shards, and desktop packaging and smoke tests as separate jobs. A server shard is reproduced locally with:

```bash
node --import ./tests/helpers/register-typescript.ts --test --test-concurrency=2 --test-shard=1/4 tests/server/*.test.ts
```

Run shards 1 to 4 for the whole server suite. Browser jobs use two workers, no retries and the same timeouts as local runs. Report local and hosted results separately. See [CI validation](ci-validation.md) for matching CI's Node, npm and environment.

## Writing reliable tests

- **Wait for the state, not for time.** Wait on a request completing, a row being saved or an element's state; hold a response with a gate when a test needs an intermediate state. No fixed sleeps, no retries, no longer timeouts to make a test pass.
- **Chat pages keep a server-sent event connection open**, so Playwright's `networkidle` never arrives on them. Use `watchNetwork(page).settled()` from `tests/helpers/network.ts`, and leave the page (`about:blank`) before restarting a service.
- **Seed a database only while its service is stopped**, so the test does not race the live scheduler's transactions.
- **Synthetic data only.** No real keys, documents or user data in fixtures; outbound requests are denied unless a test matches them.
- **Keep scratch output in the run's own directory.** On Windows the system temporary directory may be on a nearly full drive; this repository keeps test output under `.desktop-data/`.
- **Failures keep their evidence.** Browser runs use zero retries and keep the first failure's trace, screenshot and server log under `test-results/e2e-<UUID>/`, with the HTML report under `playwright-report/e2e-<UUID>/`.
- **Name a test by the behaviour it guarantees**, so a failure says what broke.

## Where things are covered

| Area | Server | Browser | Desktop |
| --- | --- | --- | --- |
| Conversations, messages, history | `crud`, `chat-lifecycle`, `chat-message-persistence`, `history-integrity`, `pagination`, `conversation-*` | `conversations`, `chat-lifecycle`, `chat-pagination`, `chat-startup`, `first-conversation`, `sidebar-conversations` | `conversation-migration` |
| Answers held by the service, parallel conversations, queueing | `live-turns`, `stream-backlog`, `conversation-session`, `model-call-controls` | `parallel-conversations` | `conversation-alerts` |
| Chat page behaviour | `chat-client`, `chat-modules`, `composer-invocation`, `ui-fixes` | `chat-actions`, `composer-tools`, `message-navigation`, `thinking`, `stream-responsiveness`, `interaction-*` | — |
| Context, compaction, memory | `context*`, `background-compaction`, `memory-lifecycle`, `prompt-*` | `context-organizing`, `memory-document` | `summary-migration` |
| Tools, terminal, approvals | `tool-*`, `terminal*`, `approval-rules`, `run-steps`, `agent-budget` | `terminal`, `tool-execution`, `execution-*`, `chat-permissions` | `terminal-migration` |
| Documents and knowledge | `document*`, `knowledge-*`, `retrieval-diagnostics` | `document*`, `knowledge-*` | `document-*-migration` |
| Tasks and scheduling | `tasks`, `scheduler-fixes` | `tasks-ui` | `task-*` |
| Models, providers, usage | `model-*`, `providers-fixes`, `deepseek-*`, `openrouter-*`, `catalog-pricing` | `model-*`, `account-settings` | `model-usage-migration` |
| Media | `media*` | `media-*` | `media-library-migration` |
| Extensions, plugins, skills | `extension*`, `plugin-packages`, `skill-marketplace` | `extension*`, `plugin-packages`, `skill-marketplace` | `extension-migration`, `plugin-migration` |
| Backups and upgrades | `backups`, `backup-fixes`, `local-workspace-*` | `account-settings` | `*-migration`, `updater`, `windows-installer`, `release-*` |
| Security and access | `security`, `access-fixes`, `local-entry`, `directory-grants` | `auth-security`, `server-diagnostics` | `bundle-boundary`, `service-environment` |
| Interface, motion, language | `motion-tokens`, `locale`, `locale-messages` (no hard-coded error sentence on the server), `tooltip-placement` | `ui-transitions`, `settings-*`, `title-bar-layout`, `sidebar-*`, `i18n`, `keyboard` | `window-*`, `startup-*`, `workspace-transparency` |

## Real model scenarios

`npm run test:real` runs the `@real` scenarios against a real provider. Nothing about a provider is kept in the repository: each run names the provider and model and gives a key, read from `RIA_REAL_API_KEY` when set and otherwise asked for without being shown.

```bash
npm run test:real -- --provider deepseek --model deepseek-flash --max-usd 0.05
```

Each scenario starts its own service with a temporary database and the selected chat model (`tests/helpers/real-model.ts`). Use one worker. The runner collects the application's reported usage after each test and keeps the total in the run's temporary directory across worker replacements. Once known charges reach `--max-usd` (default $0.05), it skips the remaining tests. A test can include multiple attempts and exceed this threshold. Calls of unknown cost are counted separately. Use a provider limit for a hard cap. If a worker exits without settling a started test, the next worker stops before making more calls.

`real-conversations.spec.ts` checks message identities and saved replies across four simultaneous conversations, reload, stop and follow-up. `real-steering.spec.ts` holds a local extension's response while the user revises the request. It checks that the same turn uses the revised instruction, calls the extension once and restores the correct answer on reload. In delegation scenarios the evaluator waits for background reports and includes the resulting parent replies before removing the workspace.

`real-eval.spec.ts` (`@eval`) scores observable results against fixed scenarios. Set `RIA_EVAL_REPEATS` (default 3) for repeated scenarios. Longer restart and verification cases run once. The configured Playwright reporter records the selected plan before workers start. Each attempt appends a start and a result to `RIA_EVAL_OUT` (default `.desktop-data/eval/latest.jsonl`). Preserve that reporter when collecting results.

For a repeatable comparison, select `@baseline` in `real-eval.spec.ts`. With `RIA_EVAL_REPEATS=1`, the 12 tests register 15 scored attempts. They cover conversation, code repair and navigation, cited handoffs, corrections, unattended work, restart, repeated compaction, tool discovery and delegation. The background evidence case seeds finished reports in the temporary database. It measures the parent finding a detail in the middle of a report. It excludes generating the reports and running the children. Use the same checkout configuration, model, provider, context settings, inputs and repeat count on both sides. Record the revision and preserve separate result files for each run.

To compare [sub-agent context modes](subagents.md#choosing-context), set `RIA_EVAL_SUBAGENT_CONTEXT=1` and select `tests/e2e/real-eval.spec.ts -g "@subagent-context"` with the real-model runner. This selects nine independent tests, one run per combination of mode and task. Each seeds the same earlier messages for a code review, a revision or a lookup. Select `-g "@handoff-transfer"` separately for six further checks covering a strict CSV export and a comparison that explicitly requires prior values and attribution.

Start with `-g "subagent-context-review-fork"` to measure one case. Check the selected and actual mode, child report and final answer, file integrity, extra reads, time to the first child tool and usage. The count of missing conversation inputs in the brief helps diagnose omissions. Inherited context may supply them, so this metric alone does not determine the score. The content checks cover the entire report and response, including surrounding explanations. Use a separate results file for each trial and unset the flag afterwards.

To compare report retrieval, run `tests/e2e/real-eval.spec.ts -g "inside a long background report|long background ledgers|repeated background records" --repeat-each=2` with the same real-model options on each build. The cases cover a single detail, distracting identifiers, chronological order and matching two conditions. Each checks the exact answer, original evidence from the selected report, delivery and absence of new work. Compare total input across all model requests and the largest individual request. Keep failures in the totals and report provider charges separately because prompt caching can vary.

`reportReads` counts successful reads by ID, including searches. `firstEvidenceRead` gives the first read that supplied the required passage, or zero if none did. It does not prove the model checked every candidate. `multipleExcerpts` counts searches with several passages. Nearby hits can share a passage. Inspect empty searches, other reports, repeat queries and continuation counts separately. Search continuation uses `nextSearchOffset` with the same ID and literal. Full JSON pages use a separate `nextOffset`.

Check the provider's remaining quota first. Run the ordinary conversation alone to measure one sample before expanding. The spending threshold is checked between tests and carried across replacement workers in the same run. A single test can exceed the threshold through multiple calls or attempts. Stop on the first failure and check actual provider billing for unknown usage.

```powershell
$modelId = Read-Host "OpenRouter model ID"
$env:RIA_EVAL_REPEATS = "1"
$env:RIA_EVAL_OUT = ".desktop-data/eval/sample.jsonl"
npm run test:real -- --provider openrouter --model $modelId --max-usd 0.05 --max-failures=1 tests/e2e/real-eval.spec.ts -g "workflow: answer a general knowledge"
# After checking the sample, select the full comparison.
$env:RIA_EVAL_OUT = ".desktop-data/eval/baseline.jsonl"
npm run test:real -- --provider openrouter --model $modelId --max-usd 0.05 --max-failures=1 tests/e2e/real-eval.spec.ts -g "@baseline"
node scripts/eval-report.mjs $env:RIA_EVAL_OUT
```

The usage table shows provider input and output totals from linked requests, linked summary calls, folds within turns, discovery calls, reads of earlier evidence, agent checks and failed tools. A fold may use several calls. Independent background summaries may lack a usage link. Tool definition size is an estimate averaged across the last step of each saved reply. It includes extension definitions once and never adds to billed tokens. Missing measurements appear as a dash or a count of available samples.

Run `node scripts/eval-report.mjs <file>` to compare suites. Each table shows the planned count and the actual starts. The pass denominator includes failures, timeouts, interruptions and attempts that never settled. Unstarted cases remain visible separately, including skips and setup failures. Historical one-line results have an unknown planned count. Individual checks count the values actually measured. Small samples show raw elapsed milliseconds. P50 and P95 appear at 20 measured durations. Cost per success divides the cost of all attempts by passes and is omitted if any cost is unknown.

The evaluator matches each submitted message to its saved reply and linked runs in the isolated SQLite database. A restart scenario checks the interrupted execution and its continuation explicitly. The trace retains execution status, offered tools when available, steps, approvals, model calls, context limits and compaction counts. Calls without a usage link are counted separately and excluded from the attributed totals. Their presence marks cost comparisons as incomplete. The JSONL omits answer text, tool inputs and outputs, reasoning and free-form error text. Model and application failures with identifiable causes are separated from environment problems, unmet acceptance checks and unclassified exceptions.

```bash
npm run test:real -- --provider openrouter --model deepseek/deepseek-v4.1-flash --max-usd 0.20 tests/e2e/real-eval.spec.ts
```

The `workflow:` scenarios cover cited handoffs, code and spreadsheet verification, long context, restart recovery, corrected file organization instructions and a manually triggered unattended task. Where the fixture provides independent evidence, checks count false completion claims, missed constraints, duplicate operations, successful recovery and scripted user interventions. Keep the same model, budget, repeat count and scenario filter when comparing changes.

```bash
npm run test:real -- --provider openrouter --model google/gemini-3.1-flash-lite --max-usd 0.15 tests/e2e/real-eval.spec.ts --grep "workflow:"
```

The picture scenarios need an image model of the same provider, added to the library and made the default with `--image-model`. The `pictures:` scenario checks drawing, editing by media ID and answering a how-to question without a generation. The `picture inspection` scenarios check the reply with and without visual input. Both use the same real chat model. The latter disables image input in its temporary model library. The usage report includes an OpenRouter image charge when the provider supplies it. The spending threshold uses known costs after each test, so check provider billing when a call has unknown cost.

```bash
npm run test:real -- --provider openrouter --model deepseek/deepseek-v4.1-flash --image-model google/gemini-3.1-flash-lite-image --max-usd 0.10 tests/e2e/real-eval.spec.ts -g "picture inspection"
```

## What tests do not cover

Real installation, upgrade and uninstall on a Windows machine, physical sleep and wake, native notification display, maximum-size archives, disk-full and power-loss behaviour, and live provider availability and billing are checked by hand: see [Windows release acceptance](windows-release-acceptance.md).
