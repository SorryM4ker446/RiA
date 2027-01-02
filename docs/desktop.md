# Desktop development and release

The Windows desktop application is a thin Electron shell around the existing Next.js application. Electron owns the window, local service lifecycle, API-key encryption, data paths, and operating-system integration. Chat and tool behavior remains in Next.js.

## Startup presentation

The first desktop window reveals the RiA lettering through a subtle mask, then
fades the lettering out before the workspace enters with a short upward fade.
The 1.28-second sequence keeps the workspace invisible until the lettering is
gone, avoiding overlapping text. It uses the existing theme tokens and saved
light/dark preference. The startup backdrop fades to transparent alongside the workspace entrance, so
its final frame already matches the chat canvas transparency before teardown.
There is no second theme setting or separate splash window. The animation ends
automatically, with no skip button or Escape shortcut. Reduced motion bypasses
the animation. Window controls remain available while workspace interaction is
paused.

The main process owns a one-time presentation claim for the first window. The
renderer prepares its themed frame before the native window is shown. Reloads,
route changes, tray restoration and service restarts do not replay the animation.
If the renderer fails to hydrate, native readiness reveals the window after at
most two seconds; a separate bounded renderer cleanup releases any pending visual
overlay. No minimum loading delay or simulated progress is added. Hidden desktop
smoke tests retain their existing hidden-window behavior.

## Runtime layout

Development data is stored in:

```text
<repository>/.desktop-data/dev/app.db
```

Installed application data is stored in:

```text
%APPDATA%/RiA/data/app.db
```

The same data directory contains file-backed `media/`, settings, migration backups and `logs/desktop.log`. The cache defaults to this directory and includes `checkpoints/`, `terminal-logs/`, `ocr/` and `chromium-cache/`. **Settings › Storage** moves the data to another drive, leaving a directory junction at this path, and can give the cache its own folder. Uninstalling or reinstalling RiA leaves the user data in place. Automatic migration backups cover `app.db` only. See [Data and cache location](data-location.md) and [Media storage and migration](media-storage.md).

Electron keeps drafts, queued messages and pending submissions in `config/chat-storage.db` so they survive a change of service port. This database moves with the data directory and stays outside portable workspace backups. After a restore, use **Backup & restore › View previous records** to review unsent items from the previous workspace.

When upgrading from a build that used Chromium local storage, RiA looks for previous service origins in the retained desktop logs. A hidden, sandboxed window reads the corresponding local records without contacting the old endpoints. Recovery depends on the old profile and launch records still being available. Distinct older drafts are held for review.

The shared **Settings → Backup & restore** section stores unencrypted portable workspace archives under `backups/`, alongside but separate from database migration `.bak` files. It supports export/import, confirmed restore with a safety archive, and retention cleanup while the service runs. **Settings → Models** stores workspace defaults and optional fallback in SQLite; provider keys remain in desktop encrypted settings and are never added to these settings or archives. See [Workspace backups](workspace-backups.md) and [Model settings and usage](model-usage.md).

Imported document text and its search index are stored inside SQLite and included in its backups. Original PDF/Word files are not retained. See [Document knowledge](document-knowledge.md) for supported formats, source references, privacy and reindexing. Document import works without a model key; chat sends relevant excerpts to the configured model.

The shared Web/desktop application client uses one SQLite connection per service process. Concurrent queries wait in the pool for up to 30 seconds instead of competing for SQLite's single write lock. Interactive transactions use the same 30-second connection-acquisition limit; their execution timeout remains unchanged. A lock held by another process still times out after 5 seconds. These limits are applied to the Prisma datasource without changing `DATABASE_URL`, database/media paths, or the schema. Restart an already-running service after updating the client configuration. This policy does not coordinate multiple service processes or turn SQLite into a multi-instance database.

The packaged Next.js server and Prisma runtime are copied to:

```text
resources/.desktop-runtime
```

## Development

Run the complete desktop development stack with:

```powershell
npm run desktop:dev
```

The [main process](../electron/main.ts) resolves the data location, applies any workspace upgrade and SQLite migrations, then initializes [desktop chat storage](project-structure.md#two-stores-for-a-desktop-conversation). It chooses an available loopback port and starts Next.js. Once [`/api/health` reports success](../electron/next-server.ts), Electron sets a random HttpOnly desktop-session cookie and [opens the window](../electron/main-window.ts).

Quitting the application stops the child service. Recovery depends on when the service fails.

- **Initial launch.** If startup fails, the [main process](../electron/main.ts) shows a native error dialog and quits.
- **Unexpected exit during use.** Electron logs the exit. The [service supervisor](../electron/local-service.ts) stops reminder and conversation checks and shows the service stopped page in the existing window. It does not automatically restart the crashed service.
- **Resume from sleep.** If the service fails its health check and Electron still owns that same instance, [resume recovery](../electron/resume-recovery.ts) restarts it. See [offline use, proxies and resume](#offline-use-proxies-and-resume).

The development terminal stays attached while Electron runs. Next.js startup and request output goes to `.desktop-data/dev/logs/desktop.log`, so a quiet terminal after TypeScript compilation does not by itself indicate a stall. The launcher must allow Electron's window to show on Windows; only background services and intentionally hidden smoke tests use hidden process startup.

Saving a changed service configuration requests a restart. With no changes, **Restart local service** is available separately. The main process coordinates this operation with data moves and update installation. If there is active work, let it finish or stop it before trying again.

Electron detaches the old page, waits for the previous server process to exit, and starts a replacement. Cookies and persisted data are retained. If the settings page fails to load, the app tries to open chat. Reminder polling and conversation notifications follow the new service independently of page navigation.

Quitting hides the Windows UI, removes the tray icon, unregisters global keyboard shortcuts and cancels any restart in progress. Electron waits for the restart to settle and confirms that the service it still owns has exited. If the service fails to stop, Electron keeps track of it and offers a retry. Startup failures and smoke runs use this same shutdown sequence.

Desktop logs rotate at 2 MiB per file, retaining the active file plus three archives (`desktop.log.1` through `.3`), up to 8 MiB total. Next stdout/stderr goes through the same parent-process writer and redaction rules instead of a file descriptor that bypasses rotation. Complete output lines are buffered across chunks for redaction; lines over 16 Ki characters are omitted, and entries larger than a file are replaced with an omission marker. Oversized logs from older versions are capped when rotated. Rotation/write failures do not stop the app; diagnostics may be lost when the log directory is unwritable. Do not use these bounded diagnostic files as durable audit logs.

Use `npm run dev` (Webpack) or `npm run dev:turbopack` to iterate on shared browser behaviour. Electron development and `npm run test:desktop:dev` both launch `next dev` with Turbopack. Electron compiles dynamic imports on demand during development. The first use of a feature such as diagram rendering can take longer while its code compiles. Hot reload stays active within each run. A service restart starts a fresh compilation because restoring the previous development cache can trigger repeated page reloads. Browser development and production builds keep their default cache settings.

`npm run test:desktop:dev` reports elapsed times from Electron launch through the initial health check, chat input verification, document export, backup restore and both service restarts. The script checks that the chat input is editable and can receive focus after the API and window checks, so it may have been usable earlier. The 120-second deadline starts when the smoke script launches Electron. Measuring the entire npm command also includes TypeScript compilation and fixture preparation.

The script reports success once the app has recorded completion, exited cleanly and passed the remaining checks in the parent process. On failure, check the last reported stage and the retained desktop log in the diagnostics directory.

The development smoke test uses the checkout's migrations and needs no standalone build. It exercises Electron IPC and restarts the local service twice, first opening the imported document and then checking the model settings after a backup restore.

## Sidebar

Drag the sidebar's right edge to resize it (176–360px; double-click restores the default, and the arrow keys adjust it when the edge has focus). Dragged well past its narrowest it folds away. The button at the right of the sidebar's header folds it. Folded, a button in the window's top-left corner takes its place: pointing at it shows the sidebar over the page, usable until the pointer leaves, with a pin button where the fold button sits; clicking either puts the sidebar back in place. Width and the folded choice are remembered. Windows narrower than 1024px always open with the sidebar folded; pinning it there lasts until the window crosses that width again.

## API keys and settings

Open **Settings** from the bottom of the sidebar. It opens over the current page, and closing it returns there. **Application** includes language, theme, close behavior, the global shortcut, updates and diagnostics. **Your RiA** has its own section. Service settings, automation, file permissions, models, usage, extensions, backups and storage are available from the same overlay.

Under **API keys**, search for OpenRouter, DeepSeek, OpenAI or Anthropic. Configured providers appear first. Use **Add connection** to set up a [custom model gateway](model-catalog.md#custom-connections). Check its host, protocol and affected defaults before editing or removing it. Use the arrow keys and Enter to select one. Switching providers keeps pending edits in the open form. Saving applies all pending changes together. The confirmation names each key marked for deletion. After saving, use **View models** to open that provider’s catalog.

If the OS key store cannot decrypt a saved credential, the desktop service starts with the other available credentials. The affected connection stays visible. Restore access to the key store and restart the service, or explicitly replace or remove the key. Removing or replacing a connection does not move its saved models or usage records to another account.

[Electron settings](../electron/settings.ts) encrypt each key independently with Windows DPAPI through `safeStorage`. The renderer receives the status of saved keys. A configured key and a catalog listing do not establish permission to use a model. After replacing a key, check the [selected model and use](model-usage.md#after-changing-an-api-key) before issuing a paid request. Any one saved provider key completes the first setup step and skips the welcome screen at the next launch. A key saved for the former separate search service is discarded the next time settings are written.

Changing the service configuration restarts the local Next.js service to refresh its environment. Saving an unchanged configuration leaves the service running. Desktop development and installed copies both use the provider keys and outbound proxy saved in Settings. Empty fields stay empty even when the project's `.env` has values for the browser loop (`npm run dev`). Plaintext API keys are not written to SQLite, normal logs, the standalone runtime, or the installer.

Under **API keys → Connection and site options**, **Look up proxy virtual addresses** is off by default. When enabled, a web read whose system DNS returns only fake IPs asks Cloudflare for the hostname's IP addresses. Web reads honor the same outbound HTTP(S) proxy and `NO_PROXY` settings. [Reading web pages](web-search-budget-and-quality.md#reading-a-page)

Extension credentials use authenticated encryption in SQLite with a separate,
stable encryption key protected by Electron `safeStorage`. Only the local service
receives that key; the renderer receives configured status. A lost or inaccessible
key requires entering the connection credentials again. Machine-local extension
connections are excluded from portable workspace archives, and restoring an
archive disables retained connections until they are checked and enabled again.
See [Extensions](extensions.md) for HTTP/MCP transports and permission boundaries.

The settings page also supports an outbound HTTP proxy, OpenRouter site name, and HTTP referrer. Chat and media model choices remain conversation-scoped preferences in the chat UI.

Tasks run inside the desktop service while the app is open, including in the tray: it looks for due tasks at startup and once a minute, and a machine that slept catches up once. Electron shows a system notification when a task finishes, fails, needs approval, is skipped or misses its time, as chosen under Settings → Automation & notifications, checking every 30 seconds and after resume; a click opens the task's conversation in the window. When an answer you started ends while the RiA window is not in front (minimized, behind another window or in the tray), Electron shows a system notification naming the conversation and saying the answer is ready, waits for approval or could not be finished; a click opens that conversation. It follows the service's conversation events rather than polling, reconnecting with a short back-off when the service restarts. Tasks' answers are left to their own notifications. Closing the app stops all of these. The notification API may be supported even when Windows notification settings or Focus Assist suppress display. See [Tasks](tasks.md) for schedules, the one conversation each task keeps, approvals and manual release checks.

**Media library** keeps generated images, uploaded pictures and historical videos in the private data folder. Use it to play or download an existing video or to locate its file. See [Media library](media-library.md) for reference protection and deletion rules.

### Upgrading from a version with video generation

RiA has removed video generation and regeneration. Old video conversations and the workspace video default reopen in chat mode. Opening them sends no prompt. Existing files stay in `media/` under the data folder. Open conversations with older public links while the [legacy video directory](media-storage.md) is still available to import their files. [Workspace backups](workspace-backups.md) retain managed videos, references and prior usage.

New builds save version 4 model preferences. Before upgrading, quit RiA and copy the full data folder and any separate legacy video directory. Older builds may reject the new settings. Before a downgrade, save the newer data separately and use the pre-upgrade copy with the old build. Reinstalling alone does not roll back data.

Desktop preferences have a separate version in `settings.json`. If the file is unreadable or uses a version the app cannot interpret, startup stops and shows the file path. RiA leaves that file in place. Close the app and check file access, open the data with the version of RiA that saved it, or restore a compatible backup. Only a missing file starts with default preferences.

## Security boundary

- The local service binds only to `127.0.0.1` on a dynamically selected port.
- Desktop API routes require the generated Host value and a random HttpOnly session cookie.
- Writes also require a same-origin browser context; non-browser main-process requests retain Cookie/Host authentication. API quotas reset when the local service restarts. See [API contracts and local security](api-security.md).
- Electron renderers use `contextIsolation`, sandboxing, disabled Node integration, and a narrow preload bridge.
- Permission requests, webviews, arbitrary navigation, and new windows are denied.
- Only HTTPS external links are handed to the operating system browser.
- A production Content Security Policy is injected into local responses.
- Health responses expose only `{ "status": "ok" }`.

## Build outputs

Create the standalone runtime:

```powershell
npm run desktop:build
```

This compiles Electron, migrates the build database at `.desktop-data/build/app.db`, builds Next.js and verifies `.desktop-runtime`. The runtime manifest lists the migration directories from `src/db/migrations`. The verifier checks that the corresponding SQL files under `prisma/migrations` match that list and that the generated Prisma client and its native engine are present.

Runtime preparation omits duplicate application TypeScript, the extra schema and migrations under `src/db`, and temporary Windows engine files. It removes unused Prisma WebAssembly bundles only when it recognises the native SQLite client. Keep the TypeScript navigation worker, compiler and declarations, the packaged search executable and the document, OCR and image dependencies. The verifier checks these resources and runs a search against sample text.

Create an unpacked Windows application:

```powershell
npm run desktop:package
```

Create the installer:

This command checks the project-local WiX compiler, prepares missing tools with checksum verification, and adds the tooling directory to its child processes' PATH. Existing tools are reused without downloading again. It then builds, packages, and records installer checksums; any failed step stops the pipeline. CI uses `node scripts/make-desktop.mjs --skip-build` after its separately validated runtime build. Version updates remain explicit.

```powershell
npm run desktop:make
```

The WiX maker produces a Chinese MSI installation wizard with a **Browse** button on the feature/destination page. Installation is per machine (for all users) and requires administrator approval; the default destination is `C:\Program Files\RiA`, and another local folder such as `D:\Apps\RiA` can be chosen. The application does not write to its installation directory at run time: the local service keeps its response cache in memory (`experimental.isrFlushToDisk: false`), and the desktop smoke test fails if it writes cache files beside its code. The final versioned installer is `out/make/wix/x64/RiA-<version>-x64.msi`. WiX 3.14.1 is a build dependency, downloaded from its official release with a pinned SHA-256 by `provision-wix.ps1`, into the ignored project tooling directory. Users installing the MSI do not need WiX or Node.js.

New MSI builds enable [default verbose Windows Installer logging](https://learn.microsoft.com/en-us/windows/win32/msi/msilogging) (`MsiLogging=voicewarmup`), including double-click launches. Windows creates an `MSI*.LOG` file, normally in the installing account's temporary directory; the log's `MsiLogFileLocation` identifies its location. Policies or explicit logging options can override this. Existing installers must be rebuilt to gain this property. Logs may contain local paths and must be reviewed/redacted before sharing.

For a failed upgrade, close RiA including its tray process and capture the failure on the affected machine with an explicit log path. From PowerShell, replacing the installer path:

```powershell
msiexec.exe /i 'C:\Downloads\RiA-<version>-x64.msi' /L*V "$env:TEMP\RiA-upgrade.log"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\diagnose-windows-installer.ps1 -InstallDirectory 'E:\Apps\RiA' -LogPath "$env:TEMP\RiA-upgrade.log"
```

The first command starts the installer; the second is read-only and can also run without `-LogPath`. It reports elevation, selected-volume/rollback-directory security readability and bounded relevant log lines, without launching an installer, changing ACLs or modifying registry settings. An unreadable protected rollback folder alone does not prove corruption.

An error setting security for `<volume>:\Config.Msi\*.rbf` with system error 5 (error 1926) comes from the earlier per-user packages. Reproduced cause: an unelevated per-user installation on a drive other than the system drive backs every removed file up to that drive's `Config.Msi`, which Windows Installer creates with system-only access, and then fails to secure each backup as the user. It happens after the files are already removed, once per file, so an interactive uninstall or upgrade shows thousands of dialogs that cannot be dismissed. It does not depend on a pre-existing or damaged `Config.Msi`, and disabling rollback does not avoid it. The installer is therefore per machine. Do not grant Everyone full control or recursively reset a drive's permissions as a workaround.

### Moving from a per-user installation

Per-user MSI releases (up to 0.1.9) cannot be upgraded in place: Windows Installer does not upgrade across installation contexts. The per-machine installer refuses to install while a per-user copy exists for the current account, with a message to uninstall it first. Uninstalling keeps `%APPDATA%\RiA`.

If that copy is on another drive, its interactive uninstall shows the error above for every file. Close RiA and uninstall it quietly instead, as the same Windows account and without elevation:

```powershell
$installer = New-Object -ComObject WindowsInstaller.Installer
$installer.RelatedProducts('{918C97A2-902B-42D0-9B52-F979309DAC68}') | ForEach-Object { Start-Process msiexec.exe -ArgumentList "/x $_ /qn" -Wait }
```

The quiet uninstall removes the files and the registration and leaves an empty, protected `<volume>:\Config.Msi`; an administrator may delete it while no installation is running.

First-time WiX preparation computes SHA-256 through .NET without requiring the `Get-FileHash` cmdlet. Windows PowerShell downloads use basic parsing to avoid an Internet Explorer dependency on unattended runners. The checksum must match before Windows' built-in `tar.exe` extracts the archive. Preparation succeeds only when extraction succeeds and both `candle.exe` and `light.exe` exist. Cached and first-time preparation both require validation when this flow changes.

The installation directory contains application files, including the `app-<version>` subdirectory. Data, credentials and Electron browser caches still use `%APPDATA%\RiA`; selecting D: for installation does not move these. Uninstall removes MSI-owned files and shortcuts, retains user data and does not recursively erase unrelated files in the selected folder. Close RiA before upgrading; keep the chosen directory consistent between releases. To relocate an existing MSI installation, back up and uninstall first, then reinstall in the new directory.

Previous Squirrel installers are a different installation system: back up, close and uninstall the old RiA installation before installing the MSI. Keep `%APPDATA%\RiA` intact to retain the workspace and encrypted settings. Do not leave both installations active. The stable MSI upgrade code must not change between releases.

Installed copies and their MSI Start menu shortcuts now use the Windows application ID `com.ria.RiA`; development runs keep `RiA.Development`. Earlier builds used `com.squirrel.RiA.RiA`. The ID change leaves the MSI upgrade code, update signing key and `%APPDATA%\RiA` location unchanged. An existing taskbar pin may retain the old identity: unpin it and pin RiA again from the updated Start menu shortcut if a second icon appears. Recheck RiA in Windows notification settings; the application does not migrate old notification history or preferences to the new identity. Keep the new ID stable across subsequent releases.

For an installed smoke test, explicitly set `$env:DESKTOP_INSTALL_DIR = 'D:\Apps\RiA'`, then run `node scripts/smoke-desktop.mjs --installed`. The test uses an isolated workspace; it does not exercise your personal data.

Builds and packaging no longer change the version. Choose the version explicitly before a release: `npm run desktop:version` raises the patch number in both `package.json` and the root `package-lock.json` metadata, rejecting mismatched versions before writing. Major/minor changes remain manual and must update both root records. A failed build keeps the chosen version, so fix the failure and rebuild with that same number; do not reuse a version already distributed to users. `desktop:make` and the CI wrapper write `verification.json` beside the installer with SHA-256 checksums and explicit unverified manual acceptance checks. Direct Forge builds must run `npm run desktop:release-manifest` separately after making the installer.

The runtime's regenerable Next.js image and scoped response caches are excluded from the packaged copy. Immutable prerendered responses under `server/app` and `server/pages`, their metadata and the prerender manifest remain in the bundle; Next.js regenerates scoped cache entries from these seeds. This uses standalone output without a build adapter. `npm run desktop:verify` conservatively reserves 102 characters for the installation prefix and rejects bundle paths that would exceed the traditional 260-character Windows path limit. Prefer a short installation path such as `D:\Apps\RiA`.

This project does not configure Windows code signing. Windows may display an unknown-publisher warning, including during in-app updates, until a signing certificate is added in a separate release process.

### Branded Setup executable

`npm run desktop:setup` embeds the verified MSI for the current version in an offline WPF executable. Run `npm run desktop:make` first. Setup verifies the embedded MSI against the standalone SHA-256. The build also exercises passive Setup with an unrelated update target and checks that it exits before staging the MSI. The EXE and its `.sha256` are written under `out/make/wix/x64/`, and both installers are recorded in `verification.json`. WiX builds the MSI and the Windows .NET Framework compiler builds the EXE.

The setup window detects the installed RiA MSI by its upgrade code and uses the existing installation directory for an upgrade. It stages its MSI under `%TEMP%\RiA-Setup` and uses the Windows Installer API to pass `APPLICATIONROOTDIRECTORY`, receive progress and request cancellation through the active transaction. Windows displays its own elevation prompt. The same MSI owns the installation transaction, rollback and public Windows uninstall entry for both downloads. Setup clears its staged payload on exit and recovers abandoned payloads the next time it stages an MSI.

`npm run desktop:setup:preview` builds `.desktop-data/setup-build/RiA-Setup-Preview.exe`. The preview uses the same window with simulated progress and cancellation. Pass a screenshot output directory as its only argument to exercise the controls and capture fresh install, upgrade, progress, cancellation, failure and success without running an installation. See [Setup executable acceptance](windows-release-acceptance.md#setup-executable-acceptance).

### Bundled fonts

The required update window and the data and cache move windows can appear before the local service starts. Their private Electron sessions load the same bundled Geist and MiSans VF subsets directly from the static output through `ria-font://app`. This works offline. A development checkout without a desktop build uses fonts from the installed dependencies. If the files are missing, the windows remain usable with system fonts.

The interface ships its fonts instead of relying on what the machine has installed: Geist for Latin text (through `next/font`) and MiSans by Xiaomi for Chinese (the `misans` package, its subsetted variable face only). The build copies just the referenced `.woff2` subsets, about 4.5 MB, into the static output. MiSans is free for commercial use under the [MiSans font licence](https://hyperos.mi.com/font-download/MiSans%E5%AD%97%E4%BD%93%E7%9F%A5%E8%AF%86%E4%BA%A7%E6%9D%83%E8%AE%B8%E5%8F%AF%E5%8D%8F%E8%AE%AE.pdf): the font files must not be modified, and they may only be distributed as part of the app, never on their own.

Font weights. Both faces are variable, and running text in the dark theme steps down from 400 to 360, because light text on a dark ground reads heavier. A known limitation remains in the desktop window. The window is transparent, so text on the see-through chat surface is drawn with greyscale rather than sub-pixel anti-aliasing. At the same weight MiSans is drawn heavier than Geist there, and Chinese looks a step bolder than Latin on the same line. CSS cannot give one family a different weight from another in the same text. Chromium ignores `font-variation-settings` inside `@font-face`. The available remedy is to declare MiSans a second time with clamped weight ranges, for example `150 340` for running text and `400 700` for everything heavier, and to set running text just below 400 so that Chinese renders lighter while Geist stays near regular. That means maintaining a generated copy of the package's roughly 80 KB of `@font-face` rules, and it has not been adopted.

## In-app updates

Installed Windows copies check the signed release before workspace upgrades, database migrations and local service startup. Development builds and smoke runs never check.

- **Required updates.** A client below the signed `minimumSupportedVersion` can only choose **Update now** or **Quit RiA**. Equal and higher versions remain supported. Update now installs the offered release, which may be newer than the minimum. A failed download or installer handoff allows another attempt or exit. Closing the prompt or pressing Escape quits, even with the tray enabled. Once installation starts, the installer owns the transition.
- **While running.** A required update found by a manual or scheduled check replaces the workspace with the same isolated update window. RiA removes the tray and shortcut, stops polling and asks the local service to refuse new work. Active work still blocks the installer until it finishes. If RiA reports busy, retry the update after the work finishes. Quitting can interrupt work.
- **Offline startup.** RiA stores a required release's signed manifest at `%APPDATA%\RiA\required-update.json` and verifies it again on startup. A failed check, missing manifest, invalid signature or older release cannot clear that requirement. A valid replacement for the same or a newer release can change or remove the minimum. If no verified requirement is available, a failed check allows normal startup. The network check has a 20-second timeout.


- **Source.** The application reads `update-manifest.json` from the latest published (non-draft, non-prerelease) GitHub release of `SorryM4ker446/RiA` through Chromium's network stack, so the Windows proxy configuration applies. The provider proxy in settings is not used. For release acceptance, `RIA_UPDATE_FEED_URL` can point the app at a folder served over HTTP containing the signed manifest and its installers. The same signature and checksum checks apply.
- **Trust.** The Ed25519 signature covers the product, version, optional minimum supported version, MSI name, size and SHA-256, plus the matching Setup EXE metadata when present. Older clients read the MSI fields. New clients prefer the signed Setup EXE when the manifest supplies one. RiA verifies the signature using the public key in `electron/update-signing-key.ts` and checks the selected installer against its signed size and hash both after download and before handoff.
- **Schedule.** RiA checks at startup, every six hours, and on resume when the last check is older than that. Turning off automatic checks in Settings › Application › Software update suppresses automatic offers for optional updates. RiA still fetches the manifest to enforce the minimum. You can check manually at any time. A newly found optional version raises one Windows notification per run; clicking it opens that card. Windows takes the notification header (app name and small icon) from the Start menu shortcut the MSI registers under the same application ID, so installed copies show "RiA" there. Development and test runs use their own application ID: Windows remembers the name and icon of the first program that posts under an ID, so a development run (which is `electron.exe`) sharing the installed ID left installed copies' notifications labelled "Electron". Notifications also carry RiA's icon themselves. While a version is offered, the sidebar shows it as a row above **Settings** with an **Update** badge. During the download, the badge shows the percentage and a thin line under the row tracks it.
- **Optional updates.** Click the update in the sidebar or settings to download, verify and install. The RiA dialog shows download progress and offers **Cancel update** or **Continue in background**.
- **Installation.** Installers download to `%TEMP%\RiA-updates`. RiA checks free space before downloading and before starting the installer. The estimate counts Windows Installer’s system-volume copies and the MSI that Setup stages in the user's temporary directory. A space failure retains the verified download for retry. A detached Windows Script Host helper confirms it can watch RiA. RiA then exits, and the helper waits for the process to stop. Clicking the RiA shortcut during installation leaves the installer in charge. The helper opens either the custom Setup progress window or the original `msiexec /passive` window. Setup verifies the current installation directory before upgrading. Windows handles elevation. The helper removes the download, records the result and opens RiA, except when Windows reports that it needs to restart.
- **Cleanup.** At start-up, RiA removes items left under `%TEMP%\RiA-updates` and reports installation, cancellation, failure or a handoff that did not run. If an install failed, RiA retains Windows Installer's verbose log or Setup's preflight error as `logs\update-install.log`. A disk-space error with a reported drive is shown in settings. RiA also removes empty folders left behind by older versions.
- **Log.** The desktop log (`logs\desktop.log` in the data directory) records each step of an update: every check's result, the download's start, completion with its duration, or cancellation, the hand-over to Windows Installer with the paths of the installer and its log, the quit, and the outcome reported at the next start. Failures and space shortfalls are logged as warnings with their reason.
- **Failed upgrades.** The MSI removes the earlier version inside the upgrade's own transaction (`MajorUpgrade Schedule="afterInstallInitialize"`). An upgrade that fails at any point rolls back to the earlier version. Its files are set aside in `Config.Msi` on their own volume until the upgrade commits. Packages up to 0.1.18 used the template's default and removed the earlier version in a separate, already committed step. An upgrade *to* those versions that failed late, for example out of space while caching the package, left no version installed. Reinstalling the MSI manually recovers such a machine; the data is unaffected. The behaviour belongs to the package being installed, so it applies from the first update *to* a version with this change. `scripts/verify-windows-installer.ps1` checks the order in every compiled MSI.

### Publishing a release

1. Raise the version (`npm run desktop:version`) and merge it to `main` with CI green.
2. On GitHub, open **Actions › Release › Run workflow** on `main`. Set the optional `minimum_supported_version` input to three numeric components no higher than the release version. For example, a release of `1.3.0` with a minimum of `1.2.10` requires updates through `1.2.9`. Set it to `1.3.0` to require every older supported client to update. **Leaving it blank makes this release optional**, so repeat the minimum in future releases to keep it in force. Clients released before minimum version enforcement ignore this field.
3. Run the workflow. It stops if a release or tag for the package version already exists. It tests the desktop, builds and verifies the MSI, smoke-tests the packaged app, and builds the themed Setup EXE from that MSI. It verifies both files against `verification.json` and signs their metadata with the `RIA_UPDATE_SIGNING_KEY` repository secret using `npm run desktop:update-manifest -- --with-setup` with the selected minimum, for example `--minimum-supported-version 1.2.10`. The draft release gets the MSI, Setup EXE, its standalone SHA-256, `update-manifest.json` and `verification.json`.
4. Run the [Windows release acceptance](windows-release-acceptance.md) on both installers from the draft. In the installation directory, check that `app-<version>/resources/LICENSE` and `app-<version>/resources/NOTICE.txt` match the release commit. Keep the source archive link in the release notes and verify that it downloads the source and build scripts for that commit.
5. On the Releases page, publish the draft as the latest release. Publishing creates the tag and makes the signed update available to installed copies.

Do not create releases or tags for this application by hand on the Releases page. A release published without the manifest offers nothing to installed copies, and it blocks the workflow for that version. To discard a failed attempt, delete its draft and run the workflow again.

The signing key is created once with `node scripts/update-signing-key.mjs <file outside the repository>`. This writes the PKCS#8 private key to that file without printing it and replaces the public key in `electron/update-signing-key.ts`. Store the private key as the `RIA_UPDATE_SIGNING_KEY` secret and in a password manager, never in the repository. Rotating or losing it means copies built with the old public key cannot accept new releases and must be updated manually once.

The first release containing the updater has to be installed manually. Versions up to 0.1.14 have no updater.

Use the installers and `verification.json` from the draft for [Windows release acceptance](windows-release-acceptance.md). Pass the downloaded manifest to both `npm.cmd run desktop:acceptance -- --init --manifest <path>` and `npm.cmd run desktop:acceptance -- --check --manifest <path>` so the manual record refers to exactly those files. The check validates the recorded results and evidence references. CI only initializes an unverified template.

## Validation and CI

`npm run test:desktop` covers Electron modules, migrations and packaging boundaries. After `npm run desktop:build`, run `npm run test:desktop:window` for the caption click and smoke checks. Use `npm run test:desktop:window:e2e` for the separate Playwright suite in isolated Electron windows. Run these commands one at a time. See [Testing](testing.md) for the available filters and profiles.

After `npm run desktop:package`, run `npm.cmd run desktop:verify -- out/RiA-win32-x64` and `npm run test:desktop:package`. The explicit path requires the packaged app, update probe, tray icon and bundled runtime to be present. With no path, verification can succeed on the standalone runtime alone if the default package directory is absent. It rejects environment files and scans selected runtime text files for known key patterns. The packaged smoke test launches `RiA.exe` with isolated data.

The [CI validation](ci-validation.md) job aggregates static and database checks, five server shards and five Chromium shards. Check the separate Windows desktop job for smoke, packaging, MSI and Setup results. Routine CI uploads failure diagnostics for seven days and keeps installers out of those artifacts. The manual [release workflow](#publishing-a-release) creates a draft. Distribution still requires [Windows release acceptance](windows-release-acceptance.md) and publication.

## Troubleshooting

**Settings › Application › Diagnostics** opens the log folder and copies the app version, runtime type, platform and resolved paths for the data, cache and log. If data has moved, the report shows the junction's target. Review local paths before sharing a report.

If an installed copy fails to start, inspect the log at the fixed path.

```text
%APPDATA%/RiA/data/logs/desktop.log
```

RiA initializes a new database in one transaction. Before upgrading an existing database it saves a timestamped copy of `app.db` in `backups/`. It then commits each migration separately, after checking foreign keys. If one step fails, that step rolls back and earlier steps stay applied. The next launch resumes at the first pending step. Keep the data directory and the backup from before the first upgrade attempt while diagnosing a failure.

If you return to an older version, use the database backup that matches that version. For example, builds that predate schedule tracking cannot maintain the record of which due time a running task claimed. Restoring a backup also returns the database to its state at that time. Keep a separate copy of newer data before restoring. The migration backup covers only `app.db`.

The same log helps when the window freezes while the process keeps running. Startup records the Windows version and GPU feature status, and the log notes when the window stops and resumes responding (with the stall length) and when the renderer or another child process such as the GPU process exits unexpectedly.


## Offline use, proxies and resume

Startup, persisted conversations, tasks, local document retrieval and backups do not require a model endpoint. Calling a model still requires its provider and credentials; lack of internet must not silently replace it. The explicit outbound proxy overrides inherited HTTP/HTTPS proxy values. Changing the desktop proxy restarts the service. On every start the service keeps the host's `no_proxy` rules (`NO_PROXY` when the lowercase variable is absent) and adds `localhost`, `127.0.0.1` and `[::1]` for local requests.

A resume event performs a bounded loopback health check. A healthy service gets its session cookie refreshed before reminder polling; an unhealthy captured service uses the existing serialized restart/recovery path and retains the local route. Duplicate events share one check, and delayed work cannot restart a newer service or continue after quit. An interrupted provider request is recorded as interrupted with unknown billing on startup and is never replayed automatically. A health timeout can interrupt an active call during recovery; inspect usage and original messages before retrying.

The automated smoke invokes the resume handler without physically suspending Windows. Native reminder delivery uses a recording sink. Neither proves Windows notification display or a physical sleep/wake cycle. Follow [Windows release acceptance](windows-release-acceptance.md) on a clean VM before distribution.


### Workspace appearance

The composer stays below the transcript. Long text scrolls inside the input, and adding attachments makes the text area one line shorter. During generation, recent tool activity and steering updates appear in the reply. The approval area holds pending decisions. Open [Execution records](execution-history.md) above the composer for the saved steps, outcomes and usage. A [sub-agent card](subagents.md#choosing-context) identifies the context used and can explain a reduced or interrupted handoff.

The navigation and title bar stay fixed while each page scrolls inside the workspace. Chat messages and conversation history have separate scroll regions. The composer stays docked below the transcript. Tasks live on the dedicated **Tasks** page, with manual tasks and schedules alongside their run history. Conversations are listed in the sidebar below the navigation. When folded, the sidebar can appear over the active page without moving the canvas or composer. Reduced-motion preferences apply to these transitions. Reload restores the saved theme before painting. Execution history stays closed until requested and run status continues to update. [Tasks](tasks.md) · [Conversation management](conversation-management.md)

**Home** puts a greeting and a question box at the centre: Enter starts a new conversation and sends the question there, through that conversation's queue. One line under the greeting says what waits on you (approvals, a task run that failed in the last day, unread notices; clicking it lists them, each opening its place) and how many tasks are still due today; with neither, it shows the date. The three most recent conversations are pills under the question box, those with something new first, and today's tasks are one quiet line at the foot of the page (done, failed or still due, in the order of the day). Without a chat model the question box is replaced by a note that opens model settings. In chat, the window's top row carries the conversation's title; clicking it opens the assistant template, its details, the conversation's long-term memory switch and **Manage templates**. Beside the title only what differs from the default shows: the template's name, and a **No memory** tag while memory is off.

The Windows chat area shares one 88% opaque background with backdrop blur across the caption and canvas, keeping the top edge continuous. Ancestor backgrounds stay transparent so the desktop is visible. Global navigation and the composer surface remain opaque for readability. The dock around the composer and execution-record trigger is transparent. Messages, execution-record trigger and centered composer share a 672px content column. The memory-exclusion control sits with the other header settings and retains its checkbox semantics. Workspace chrome uses spacing and surface contrast rather than full-width divider lines. Non-chat pages use the same surface color behind the caption and page. The desktop surface clips to 14px corners, including overlays, and becomes square when maximized. Windows 10 and Windows 11 use the same transparent native window without Acrylic or Mica. CSS backdrop blur only affects application layers, not the desktop behind the native window. Other platforms retain an opaque native backdrop. Desktop smoke tests check transparency after maximize, restore and resize. Verify dragging, resizing, caption clicks and contrast before distribution.

Use **Tasks** to create or edit schedules and inspect run history. **Settings › Automation & notifications** controls task notifications and background task rules. Unsaved settings stay available while switching sections. A default model change updates the workspace preference without restarting the local service.


Conversation actions appear on hover or keyboard focus (always visible on touch devices). Tasks are rows with their schedule, next run and state, and a ⋯ menu to run, stop, open the conversation, edit, pause or delete; **New task** opens a dialog with the kind, prompt, schedule and time zone. A refused save keeps what was typed. Every form dialog (a task, an assistant template, a knowledge entry, an extension connection or its tool selection, a plugin import) closes the same way: unchanged, it closes at once; once something in it was changed, a click beside it, Escape, its close button and **Cancel** all ask before discarding the changes. Panels that only show something, such as plugin or Skill details, close without asking. Re-reading the list after a change retains its rows. Saved rail widths are applied before hydration. Scrollbars live inside panels and appear when content exceeds the viewport; a home page that fits does not need a scrollbar. Thumb contrast is strengthened for both themes.


Windows caption actions animate the transparent application canvas before minimizing or closing, and use short fade/scale transitions around native maximize/restore. Restoring a minimized or tray-hidden window animates it back in. Windows owns the native geometry and remembered restore bounds. Alt+F4 and the caption close button follow the configured quit or tray policy. When RiA quits, it cancels pending window transitions, hides its windows and releases the tray icon before stopping the local service. Closing to the tray keeps that service running. Repeated maximize clicks coalesce during a transition, queued close takes precedence, and an unavailable renderer cannot delay a native action beyond 300 ms. Animations respect `prefers-reduced-motion`.
