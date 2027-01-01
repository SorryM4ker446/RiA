# RiA plugin packages

Plugins combine reusable skill instructions with optional MCP/HTTP connections.
Existing standalone connections, MCP discovery, tool allowlists and approvals remain.

## Use and lifecycle

**Settings → Extensions → Plugin marketplace → Discover skills** searches the public skills.sh directory.
Enter at least two characters (for example `writing` or `react`), press **Search**,
then **View details** to read `SKILL.md`, inspect bundled files and check compatibility.
Press **Install skill** and enable the installed package in **My extensions → My plugins**.
For example, search `vercel-react-best-practices`, select the entry from
`vercel-labs/agent-skills`, install and enable it, then ask the assistant to review
a pasted React component for performance issues. A tool-capable chat model can
load the relevant guidelines and rule files. A Skill grants no extra permissions.
[Workspace and individual file access](terminal-tools.md#files-outside-the-workspace)
follow the same rules as in other conversations.

The directory returns up to 30 matches per explicit search, with public install
counts. Currently only GitHub `owner/repository` sources with downloadable textual
snapshots are supported; unsupported results are counted, not silently installed.
Some indexed skills have no snapshot and return an actionable unavailable message.
RiA's [marketplace client](../src/lib/plugins/skill-marketplace.ts) queries
`/api/search` on skills.sh and fetches the selected snapshot from
`/api/download/{owner}/{repository}/{skill}`. It checks the files and computes
a content hash before offering the package for installation.

The **RiA featured plugins** section retains the bundled catalog. Search by name/purpose,
inspect skills and connections, then **Install plugin**. Browsing
and installation never detect services or execute business calls. New packages
start disabled in **My extensions → My plugins**. Skill-only packages can be enabled
immediately. Combined packages require configuration, successful connection
detection and explicit tool selection before package activation. Credentials
remain in the existing encrypted connection store, outside the package manifest.

When tools are available, RiA gives the model a catalog of enabled skills.
It uses up to 2% of the model's available input budget, after reserves.
Names and complete lookup keys take priority over descriptions. Small windows
may omit entries. Selecting one or more skills in the slash menu gives the
model their lookup keys even if the catalog has no room for them.
The model uses `readPluginSkill` to read the relevant instructions by package
and skill ID, or by package and path for community skills. A package ID
alone lists the available skills or files. When a package contains a single
inline skill, its ID alone also works for reading the instructions. File pages contain
up to 12,000 characters. A partial result includes a `nextOffset` to continue
from the first omitted character.

When the model cannot call tools or the assistant template has no tools, select
each skill you want in the slash menu. Naming a skill in prose alone cannot
load it. RiA includes each selected skill once for this message. Community
skills use the installed `SKILL.md` in full. The model cannot open additional
files. If the selection and request exceed the input budget, reduce the
selection or choose a larger window. RiA does not silently truncate the
instructions. Chat-only turns receive no automatic catalog or guidance.
Approvals continue the current selection. On later turns, RiA keeps the
record of a skill read and omits its instructions from automatic history
and restart excerpts. You can still inspect the original result.

The reader itself is absent from the slash menu and template
capability list. Reading guidance grants no extra tool permissions. The complete
downloaded files are saved in the package manifest in the local SQLite database,
not truncated to the inline instruction limit or written to executable folders.
Reading installed files works offline and rechecks package enablement each call.
The original SKILL.md (including full frontmatter, license and dependency notes)
is preserved and visible, even when a list description is shortened.

Community snapshots provide guidance and read-only text resources. Scripts are
preserved as references, never launched, and required runtimes, accounts, browsers
or services are not auto-installed. Skills requiring those capabilities can only
complete the parts supported by the configured RiA tools; the assistant must report
missing capabilities. Installing a Skill does not install an MCP connection or
arbitrary Claude/DSH plugin runtime.
The model applies relevant skills without gaining any additional permissions.
Tool allowlists, directory grants, schema checks, budgets and the conversation's
[approval rule for external tools](extensions.md#add-and-use-a-connection)
still apply. Image mode does not load these chat skills.
This adds guidance, not a guarantee of model instruction-following quality.

**Disable plugin** blocks its tools, cancels active operations, invalidates approvals and
removes skills from subsequent chat context. Reviewed tool selections remain for
reactivation. Text already sent upstream cannot be retracted. An unavailable or
reconfigured connection suppresses the combined package's guidance until all its
connections are ready again. **Uninstall plugin** atomically removes the package, its owned
connections and encrypted credentials; unrelated connections, chats and historical
results remain. Owned connections must be removed through package uninstall.

## Import format

**Import plugin** accepts `.ria-plugin.json` files or pasted JSON. **Preview plugin** validates
without writes/execution. Installation revalidates the normalized content and
SHA-256 digest; draft edits invalidate previews. A digest identifies content, not
publisher trust. Author fields are self-declared. Ready-to-import examples:

- [Writing skill](examples/writing.ria-plugin.json)
- [Skill + Context7](examples/library-docs.ria-plugin.json), using the provider's
  [published endpoint and authentication setup](https://github.com/upstash/context7#installation).

Required manifest fields: `format: "ria-plugin"`, `schemaVersion: 1`, unique `id`,
`name`, semantic `version`, `author`, `description`, and at least one skill or
connection. Skills have unique `id`, `name`, `description`, Markdown `instructions`.
Connections have unique `id`, `name`, existing extension `config`, and optional
credential declarations (`key`, `required`, `description`); values are rejected.
HTTP configs use `type: "http"`, exact `url`, `method`, `description`, object
`inputSchema`; detection remains HEAD-only. MCP uses existing Streamable HTTP or
stdio contracts. Overrides stay separate from the immutable manifest.

Local programs need separate process consent, installed executables and absolute
paths; they are desktop-only. There is no runtime download, npm/shell installer,
archive extraction, remote URL import, SKILL.md directory import, arbitrary
JavaScript/hooks or third-party plugin-runtime execution. Adapt skill instructions
to this format; bundled scripts are not executable plugin components.

The normalized package is limited to 2 MiB, with an additional allowance for the
install envelope. Snapshots can include 256 files of up to 500,000 characters
each within that size. RiA accepts up to 12 installed packages, each with up to
8 skills and 4 connections. Inline instructions have limits of 6,000 characters
per skill, 12,000 per package and 24,000 across enabled packages.

Plugin connections share the [extension limits](extensions.md#bounds-and-protocol-limits)
with standalone connections. RiA allows 20 connections, up to 256 discovered
tools per connection and 256 enabled external tools in total. Up to 32 enabled
tools can use **Always load**. Uninstall a package before installing another
version with the same ID. Upgrades and rollback are manual.

## Persistence and API

Migration `20261018120000_plugin_packages` adds machine-local `plugin_packages`
and nullable ownership on `extensions`; existing standalone IDs/settings/states
remain intact. Startup migrations create a safety backup and run once. Install
and uninstall are SQLite transactions. Older app versions must not manage new
packages. Portable archives omit packages/connections; restore retains their local
declarations but disables both and invalidates approvals. Detect and activate again.
Keep source JSON separately to move packages to another machine.

- `GET /api/plugins`: installed packages and bundled catalog, no-store.
- `GET /api/plugins/skills?q=...`: skills.sh search, local access, no-store.
- `GET /api/plugins/skills?repository=owner/repo&skill=slug`: download/validate
  snapshot and return the existing install preview (`manifest`, `digest`).
- `POST /api/plugins/preview`: manifest → normalized manifest/digest.
- `POST /api/plugins`: `{manifest,digest,allowLocalProcesses?}` → inactive install.
- `PATCH /api/plugins/:id`: `{revision,enabled}` → state change.
- `DELETE /api/plugins/:id?revision=...`: uninstall and remove owned connections.

Routes retain local access, Host/origin policy, restore exclusivity, bounded bodies
and the shared extension mutation quota. Lifecycle writes require current revisions.
Tests cover validation, atomicity, ownership, bounds, credentials, real chat context,
HTTP/MCP approval, cancellation, restart, uninstall, migration and restore. Browser
acceptance includes dark/light, narrow layouts and reduced motion. Services/model
replies are deterministic fixtures, not live service/model-quality validation.

Marketplace requests use a fixed `https://skills.sh` origin with only its exact
apex-to-`www.skills.sh` redirect allowed. They omit cookies, provider keys and
connection credentials, have a 15-second timeout, bounded streamed responses,
request cancellation and a separate 30/minute quota. No git, npm, shell or installer
subprocess runs. Search/details perform no database writes. Installation uses the
exact previewed snapshot and existing digest check and atomic lifecycle; it does
not silently fetch newer content. Reinstall requires uninstalling the old package.
The upstream `hash` is retained as an opaque snapshot identifier; an independently
computed SHA-256 `contentHash` binds sorted file paths and full contents, while
the package digest covers metadata too. These are integrity identifiers, not a
publisher signature. Safe relative paths, unique filenames, required entrypoint
and bounded YAML frontmatter are validated; aliases, duplicate YAML keys and
unsupported binary files are rejected before installation. The manifest's optional
`marketplace` object is backward compatible with existing `.ria-plugin.json` packages.
