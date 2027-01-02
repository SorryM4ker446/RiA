# Validating changes against GitHub Actions

The workflow in [ci.yml](../.github/workflows/ci.yml) is the source of truth.
Before investigating a failed run, read the failed job's logs and retained
diagnostics, including the checked-out merge commit and runner image. A local
checkout may contain changes that the failed run never tested.

The current jobs use Windows runners, Node 24.9.0 and npm 11.19.1. Each Node job
pins npm before installing dependencies or running scripts. `packageManager`
alone does not change the npm bundled with Node. `windows-latest` is a moving
runner image. Matching Node and npm locally does not reproduce Windows Server,
installed tools, policy, cold caches or runner performance.

The **Validate application and local database** job waits for static and
database checks, five server shards and five browser shards. **Build and
smoke-test Windows desktop package** reports separately. Check both results.

## Application and database

For a local reproduction, use a disposable checkout with the candidate changes,
close other builds and application processes, and run in PowerShell:

```powershell
node --version # Must report v24.9.0
npx --yes npm@11.19.1 --version
$env:CI = 'true'
$env:APP_RUNTIME = 'test'
$env:LOCAL_DATABASE_FILE = ".desktop-data/ci-local/$([guid]::NewGuid())/app.db"
$env:OPENROUTER_API_KEY = ''
$env:DEEPSEEK_API_KEY = ''
npx --yes npm@11.19.1 ci
npx --yes npm@11.19.1 audit --audit-level=low
npx --yes npm@11.19.1 run db:generate
npx --yes npm@11.19.1 run db:check
npx --yes npm@11.19.1 run lint
npx --yes npm@11.19.1 run typecheck
npx --yes npm@11.19.1 run test:db
```

Stop on any nonzero exit. `npm ci` removes installed dependencies; do not run it
while another process is using that tree. Audit uses the current advisory
database, so an unchanged lockfile can fail after a new advisory or affected
version range is published. Repair the affected dependency and retain the audit
gate rather than ignoring it.

Run the five server shards with the workflow's test concurrency and empty
provider keys. Check each exit status. Node distributes sorted test paths
round-robin, so adding a file can change which suites share a runner. When
adjusting the matrix, check the slowest shard including installation time.

```powershell
npm run terminal:build
if ($LASTEXITCODE) { throw "Terminal supervisor build failed" }
foreach ($shard in 1..5) {
  node --import ./tests/helpers/register-typescript.ts --test --test-concurrency=2 --test-shard="$shard/5" tests/server/*.test.ts
  if ($LASTEXITCODE) { throw "Server shard $shard failed" }
}
```

For browser validation, use the production-build harness, two workers per shard
and zero retries. CI runs five independent browser shards with `fail-fast: false`.
The validation gate requires every shard to pass. Each shard builds its own
runtime and uploads a uniquely named diagnostic artifact on failure. Runners
have separate databases, build directories and browser state. For a local run,
stop the development server and avoid concurrent builds or desktop smoke tests
in the same checkout.

```powershell
npx.cmd --yes npm@11.19.1 exec -- playwright install chromium
npx --yes npm@11.19.1 run test:e2e:diagnostics
npx --yes npm@11.19.1 run test:e2e
```

The full local command covers the same cases without sharding. To reproduce
the first CI shard, run `npm.cmd run test:e2e -- --shard=1/5` with npm 11.19.1.
In PowerShell, `npm.cmd` preserves the `--` separator. Check that the printed
Playwright command includes `--shard=1/5` before comparing results. The workflow
gets the total shard count from the browser matrix. Keep the shard
numbers consecutive starting at 1. After resizing the matrix, compare
`npm.cmd run test:e2e -- --list --reporter=list` with the combined test names from
each shard using the same flags plus `--shard=1/5` through `--shard=5/5`.
Every test must appear exactly once. Check elapsed times on Actions because
test files vary in cost and every runner repeats installation and build steps.

The browser harness creates its own database, media, cache and user folders
for each run. The server tests use isolated fixtures too. Keep the complete
browser gate after running targeted cases. The desktop job checks
[streamed rendering](../tests/e2e/desktop-stream-rendering.spec.ts),
[interrupted replies](../tests/e2e/desktop-turn-recovery.spec.ts) and
[required updates](../tests/e2e/desktop-required-update.spec.ts) in Electron.
The rest of the window suite, visual checks, performance checks and paid
provider scenarios run on demand.

## Windows desktop

Use a separate clean Windows checkout with the same test environment as above.
The commands below assume `npm --version` reports `11.19.1`. Run `npm ci` and
`npm run db:generate` first. Close other Electron runs before the caption check.
Run each step in order and stop on failure. The installer transaction fixture
requires an elevated shell on a disposable runner.

```powershell
node node_modules/electron/install.js
npm run test:desktop
npm run desktop:build
npm run test:desktop:smoke
npm.cmd run test:desktop:smoke -- --maximized
npm run test:desktop:data-move
npm run test:desktop:cache-move
npm run test:desktop:caption
npm.cmd run test:desktop:window:e2e -- tests/e2e/desktop-turn-recovery.spec.ts tests/e2e/desktop-stream-rendering.spec.ts
npm.cmd run test:desktop:window:e2e -- tests/e2e/desktop-required-update.spec.ts
node scripts/make-desktop.mjs --skip-build
npm run desktop:verify
npm run test:desktop:package
./scripts/verify-windows-installer.ps1
npm run desktop:setup
./scripts/make-setup.ps1 -CheckPreview
./scripts/test-setup-transaction.ps1 -PerMachine
npm.cmd run desktop:acceptance -- --init
```

`--skip-build` reuses the standalone runtime built and exercised above.
The packaged smoke run launches the unpacked executable. The preview exercises
Setup's window states, and the transaction test installs isolated fixture MSIs.
The last command creates a blank [Windows acceptance record](windows-release-acceptance.md).
Testing both release installers in a VM remains a separate step.

The [release workflow](../.github/workflows/release.yml) runs on request on
`main`. Its optional `minimum_supported_version` input sets the [minimum supported client version](desktop.md#publishing-a-release).
It repeats desktop tests, packaging, packaged smoke and installer checks,
signs the update manifest and creates a draft. Acceptance and publication follow
separately.

## Failure diagnostics

Look for artifacts from the same run ID and attempt. Both workflows retain
available failure diagnostics for seven days. Early failures can occur before
any matching files exist.

- `playwright-diagnostics-<run>-<attempt>-<shard>` contains `playwright-report/`
  and `test-results/`. Match the failing test in the report to its first trace,
  screenshot and any attached standalone server log. Each shard also runs
  `test:e2e:diagnostics`, which deliberately fails a nested test to check that
  the harness preserves this evidence.
- `desktop-diagnostics-<run>-<attempt>` collects desktop logs from isolated
  smoke, moved-data and caption runs, any transparency failure screenshot,
  and Setup, preview and MSI transaction diagnostics.
- `release-diagnostics-<run>-<attempt>` collects smoke logs and the Setup,
  preview and MSI fixture diagnostics from the release job.

Review paths and other sensitive details before sharing diagnostic files.

## Synchronising browser checks

Tests should synchronize on the contract being exercised. Attachment checks
wait for the upload response before checking the rendered attachment. Terminal
checks require a visible stop control, since text assertions alone can match
output inside a collapsed disclosure. Saved summaries can arrive before full
tool details: delayed terminal details must gain their automatic expansion while
preserving explicit mouse and keyboard choices. These transitions are covered
without longer timeouts or retries.

Task date checks wait for the calendar's exit animation to unmount its popover
and return focus to the date trigger before filling the separate time field.
Filling during that handoff can clear the old value and send the replacement
text to the trigger instead, leaving native required-field validation to block
submission. The one-off task regression slows the real exit animation and
checks that time entry starts after the handoff, while preserving local-time
and restart assertions.

The evaluation-template failure check uploads its fixture document through the
authenticated API context before first opening the knowledge page. It arms the
malformed-response route and response waiter before navigation. Uploading from
an already mounted page and then reloading can leave an initial template request
pending; its response can satisfy the waiter even though navigation discarded
its body. The check still verifies the malformed body, visible error and explicit
retry against the real template endpoint.

The recently edited files summary appears only after the reply finishes. Its
browser test consumes the submitted chat stream and waits for the composer to
leave its busy state before checking the summary. Terminal work on the hosted
runner can outlast the UI assertion budget while the tool is still running.
Keep the turn's overall timeout and all file, persistence and desktop
bridge assertions; do not start a finished-result assertion at submission time.

Database persistence is not stream completion. Before restarting a fixture
server, consume the chat continuation, wait for the composer to leave its busy
state and unload the page. The extension discovery regression holds the final
stream flush after persistence to exercise this boundary deterministically.
Long terminal commands keep their complete text in the DOM, grouped into blocks
whose offscreen layout is deferred. Browser checks retain the multi-megabyte
transport and command hashes, verify native selection hashes and scroll to the
last block; rendering optimization must never truncate approval or saved input.

Native selection forces Chromium to lay out the complete script. Its checks for
two saved multi-megabyte commands run independently at desktop and narrow widths,
using saved-history fixtures. The real terminal integration approves one
multi-megabyte script and verifies complete transport, persisted and DOM hashes,
reload, and a follow-up request that resends the script as history. Approving a
second long script in that case doubled its continuation to about 6 MB; a hosted
trace showed that request alone taking about 20 s of the 45 s budget, against
about 4 s locally, without exercising another contract. Per-call approval of
successive tool calls is verified separately with short commands. Keep these
contracts covered without accumulating all layout work in the real execution
case's timeout budget. Intermediate persistence checks read the isolated
database directly, avoiding repeated multi-megabyte transfers through
`page.evaluate` and the trace recorder. Reload still reads the complete HTTP
history and verifies the rendered command hash.

PDF extraction disables canvas's automatic system/user font discovery inside
the parser worker. PDF.js's `useSystemFonts: false` applies after canvas module
initialization and does not prevent that scan. The worker continues to use
bundled PDF fonts and the existing parse/cleanup limits. A regression rejects
any host font enumeration while extracting real PDF text. Parser timeout logs
include only the format and a fixed phase (startup, PDF module import, document,
text or cleanup); inspect those alongside the desktop smoke failure before
attributing another 504 to runner speed. A local pass does not establish the
cause of an intermittent hosted timeout.

Animation checks synchronize with committed DOM state and sample the real CSS
transition at a controlled point on its Web Animations timeline. A fixed number
of animation frames does not guarantee positive elapsed animation time on a
hosted runner. The approval disclosure regression still requires a real height
transition, an intermediate height strictly between the collapsed and expanded
states, reduced-motion behavior, keyboard toggling and narrow-screen controls.
An additional Chromium case uses CPU throttling to exercise slower rendering;
this simulation is separate from validation on the actual hosted runner.

Conversation-switch layout checks wait for the saved model label and its initial
width transition to settle before recording the interaction. History can be ready
while that earlier transition is still running: a hosted trace captured its final
one-pixel movement before the conversation-list click. The check waits for the
actual animation and temporary inline width to clear, then watches through the
list's closing animation without a fixed delay. Exact frame-by-frame position and
unexpected-layout-shift assertions remain in place. A separate case uses 6x CPU
throttling, while model-selection tests still verify intentional width easing.

Report local commands, environment, scope and failures separately from hosted
Actions results. Only a new successful hosted run establishes that GitHub
Actions passed. Changes remain unpublished until the repository owner submits
them.
