# Assistant templates

RiA's shared instructions cover how it interprets the user's request, uses evidence and verifies delegated work. Simple questions can get a direct reply. Longer tasks can use planning, progress updates and checks appropriate to the work. The instructions call for checking earlier results before repeating actions that may already have taken effect. Workspace guidance applies to its active workspace, and retrieved material supplies evidence. Active tools provide their own usage instructions, and the application enforces permissions and approval rules.

RiA starts with four templates. Each lists the tools selected for that template.

| Template | Revision | Focus | Tools |
|---|---|---|---|
| Knowledge assistant | 4 | Ground answers in the user's material, checking the surrounding passage when scope is unclear. | Knowledge search, read document, web search, convert and export document, save knowledge entry |
| Writing assistant | 3 | Write for the audience and purpose. Preserve meaning, voice and established facts when revising. | Knowledge search, read document, web search, convert and export document, save knowledge entry |
| Coding assistant | 5 | Trace the behavior to the code that owns it and choose checks that exercise the change. | Terminal, workspace file reading and editing, knowledge search, read document, web search, create task |
| Research assistant | 4 | Prefer original sources and compare claims in their date, scope and context. | Web search, knowledge search, read document, convert and export document, save knowledge entry, create task |

## Tools and permissions

Choose terminal commands, workspace file reading and workspace file editing separately. Reading includes listing folders, searching files, navigating code and reviewing differences. Editing also allows batch edits. Terminal status, logs and stop controls follow the terminal selection. Older configurations that granted both file operations through the terminal keep that access when loaded.

An empty selection disables model tool calls. With tools enabled, RiA can also offer helpers for plans, questions, history, memory and enabled [plugin skills](plugin-packages.md) when applicable. Selecting [delegation](subagents.md) allows checking sub-agent reports. Delegation and [on-demand tool discovery](extensions.md#loading-tools-on-demand) respect the tools available to the parent. Context compaction remains an application action.

Templates grant no folder permissions. The conversation's approval rule still applies. Creating a task or saving a knowledge entry asks for approval except under Full access. External tools ask under Ask and Accept edits, go through review under Auto and can run directly under Full access. A [fallback model](model-usage.md#optional-fallback) must support the request's tools and inputs and have room in its context window.

## Editing and applying templates

The upgrade revises built-in templates that still have their shipped instructions and revision. It preserves user edits and deleted defaults. New conversations use the current template. Existing conversations keep their saved template snapshot until the user chooses **Template details → Update to latest template**. Updating the template retains earlier messages.

Open **Assistant templates** from the sidebar. **New template**, **Edit** and **Create copy** open the same dialog. Saving a copy creates an independent template. Closing with unsaved changes asks before discarding them. The tool list groups related actions and offers search for longer lists. **Copy assistant instructions** copies the instructions to the clipboard.

You can store up to 50 custom templates in addition to the defaults. Editing and deleting work the same way for both kinds. Deletion asks for confirmation. **Restore defaults** brings back deleted defaults and preserves edits to the remaining ones.

A template stores its name, description, instructions, optional chat model, selected tools, knowledge topics and long-term memory switch. Without a bound model it follows the conversation's model. Choose a usable chat model from **My models** for a new binding.

If a provider refuses access, you can still edit the template and keep its existing model. RiA checks access when applying the template or starting a reply. [Restore access](model-usage.md#after-changing-an-api-key) or select a different model. To change an existing conversation, apply the updated template or detach it. The [template store](../src/lib/assistants/store.ts) checks new bindings separately from unchanged ones.

**New conversation** saves a snapshot of the configuration and uses the template name as the default title. Use the conversation title menu to apply a template to an existing chat. Changing templates updates an automatic title that still matches a placeholder or the old template name. A user-chosen title takes precedence. A [task's conversation](tasks.md) always uses the **General assistant**.

**Template details** shows the saved revision, tool count, model, memory and knowledge scope, and instructions. These details remain available after deletion. Apply changes with **Update to latest template**. A request already in progress keeps its original configuration.

Applying a template sets the memory switch and replaces the previous topic scope. You can change the memory switch independently. The snapshot's topics limit document searches until the template is replaced or removed. With no topics selected, searches cover the whole library. Removing a template restores the general instructions, tool scope and library-wide search while preserving the current memory switch. Template changes clear cached summaries and keep the original messages.

Templates have no retrieval settings of their own: every search uses the same defaults (at most 8 sources and 8000 characters of excerpts). A template or conversation saved when templates still carried a retrieval strategy reads without error, and that setting is ignored; saving the template again leaves it out.

## Local API

- `GET /api/assistants`: default and custom templates, with the fields `id`, `revision`, `builtin` (whether it is a default template) and `config`. Default templates come first.
- `POST /api/assistants` creates a custom template. The model is `{providerId, modelId}` or `null`. Supply unique IDs in `tools`. Set `workspaceFileToolsExplicit: true` to select file access independently of terminal access, with at most 66 tool IDs. Legacy configurations accept up to 64 and expand `runTerminalCommand` to include `readProjectFile` and `editProjectFile`.
- `PATCH /api/assistants/:id`: `{revision, config}`. A revision mismatch returns 409 so that another edit is not overwritten.
- `DELETE /api/assistants/:id?confirm=true&revision=1`: no request body; confirms deletion of the given revision. This also applies to default templates.
- `POST /api/assistants/defaults`: puts back deleted default templates and returns `{data, restored}`; default templates that still exist are not rewritten.
- `POST /api/conversations`: may include `assistantTemplateId`. Creating the same conversation ID again does not overwrite its snapshot.
- `PATCH /api/conversations/:id` accepts `{assistantTemplateId}` to apply the latest configuration and `null` to remove it. Send memory changes separately. Topic selection belongs to the template.

Template writes are limited to 30 per minute, and every endpoint uses the existing local credential, Host/Origin checks and restore mutual-exclusion rules. Conversation lists and details return `assistantConfig`, which is `null` for older conversations. A conversation bound to a template model rejects a different model sent by the client.

The SQLite migration that added templates keeps existing conversations and data, and on the first upgrade the desktop migrator makes a safety copy of the database. Portable backups include every template (default templates included) and every conversation snapshot. Restoring maps the identities of custom templates, while default templates keep their original IDs. Snapshots of deleted templates are retained as well. After restoring an older backup without default templates, **Restore defaults** puts them back. A new backup must be restored by the same or a later version. Existing folder authorizations are still revoked on restore. No new environment variables or dependencies are required.

Acceptance covers editing, deleting and restoring default templates, copying a template, setting topics and tools, and creating a conversation; after editing a template, check that the old snapshot is unchanged, update it explicitly, then delete the template and restart the service to confirm that the conversation keeps its snapshot. Tool restrictions, restore and migration are covered by automated tests; the quality of real model answers is checked separately through the [knowledge search evaluation](document-knowledge.md).
