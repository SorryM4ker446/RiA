import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { asSchema } from "ai";
import type { TerminalSources } from "@/lib/terminal/environment";
import { createTestDatabase } from "../helpers/database";
import { createTempDirectory } from "../helpers/temp-directory";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { mergeConfiguredTerminalEnvironment, resolveTerminalEnvironment } = await import("@/lib/terminal/environment");
const { getTerminalSession, runTerminalCommand, verifyTerminalApproval } = await import("@/lib/terminal/runtime");
const { projectTerminalInputs, sanitizeTerminalToolCall } = await import("@/lib/terminal/model-input");
const { captureFileSnapshot } = await import("@/lib/terminal/file-changes");
const { projectRequirements, toolResolution } = await import("@/lib/terminal/tool-resolution");
const { terminalForTurn } = await import("@/tools/terminal");
const onWindows = { skip: process.platform !== "win32" };

after(async () => {
  await db.$disconnect();
  cleanup();
});

function environment(t: TestContext, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

function inspectionRoot(t: TestContext, prefix: string) {
  const { root, remove } = createTempDirectory(prefix);
  t.after(remove);
  // Match the real path a directory grant supplies even if TEMP uses DOS names.
  return realpathSync.native(root);
}

async function workspace(t: TestContext) {
  // Keep the inherited spelling for PATH. A grant canonicalizes the project
  // independently, and PowerShell can expand a short name for a .ps1 script.
  const { root, remove } = createTempDirectory("ria-inspection-");
  t.after(remove);
  const project = join(root, "project");
  mkdirSync(join(project, "service"), { recursive: true });
  const grant = await createGrant({ path: project });
  t.after(async () => { await revokeGrant(grant.id); });
  const tool = await terminalForTurn();
  const schema = asSchema(tool.modelInputSchema!);
  const validate = (input: object) => schema.validate!({ grantId: grant.id, cwd: "service", ...input });
  async function bind(input: object) {
    const result = await validate(input);
    if (!result.success) assert.fail("An ordinary foreground inspection should validate");
    return result.value;
  }
  async function inspect(inspectTool: string) {
    const input = await bind({ inspectTool });
    const result = await runTerminalCommand(input);
    assert.equal(result.status, "completed", result.stderr);
    assert.equal(result.cwd, join(grant.realPath, "service"));
    assert.equal(result.shell, input.binding!.shell!.label);
    assert.equal(result.id, input.binding!.sessionId);
    assert.ok(result.toolResolution);
    assert.equal(result.toolResolution.runtimeVersion, "not probed");
    return result;
  }
  return { root, grant, project: grant.realPath, bind, validate, inspect };
}

test("PowerShell resolves launch order, shadowed tools and local Python constraints without starting a candidate", onWindows, async t => {
  const { root, inspect, project } = await workspace(t);
  const active = join(root, "active tools"), first = join(active, "Scripts"), second = join(root, "shims");
  for (const directory of [first, second]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "python.cmd"), "@echo off\r\necho started>started.txt\r\n");
  }
  const marker = "unrelated-value-must-stay-private";
  environment(t, {
    PATH: [first, second, join(root, marker), process.env.PATH].join(";"),
    VIRTUAL_ENV: active, PYTHONPATH: marker, OPENROUTER_API_KEY: marker,
  });
  writeFileSync(join(project, ".python-version"), "3.9\n");
  writeFileSync(join(project, "service", ".python-version"), "3.12.5\n");
  writeFileSync(join(project, "pyproject.toml"), `[project]\nrequires-python = ">=3.11,<3.13" # ${marker}\n`);
  const result = await inspect("python.cmd");
  const info = result.toolResolution!;
  assert.equal(info.selected?.kind, "Application");
  assert.equal(info.selected?.target, join(first, "python.cmd"));
  assert.equal(info.selected?.pathSource, "launch");
  assert.ok(info.selected?.locations?.includes("VIRTUAL_ENV"));
  assert.equal(info.shadowed[0]?.target, join(second, "python.cmd"));
  assert.equal(info.shadowed[0]?.possibleManagerEntry, true);
  assert.equal(info.variables.VIRTUAL_ENV.effective, "launch");
  assert.equal(info.variables.PYTHONPATH.launch, true);
  assert.equal(info.variables.PYTHONPATH.user, null);
  assert.equal(info.variables.PYTHONPATH.machine, null);
  assert.equal("NVM_HOME" in info.variables, false);
  assert.deepEqual(info.requirements, [
    { file: "service/.python-version", fields: { version: "3.12.5" } },
    { file: "pyproject.toml", fields: { "[project].requires-python": ">=3.11,<3.13" } },
  ]);
  assert.equal(existsSync(join(project, "service", "started.txt")), false);
  assert.deepEqual(result.fileChanges?.files, []);
  assert.equal(JSON.stringify(result).includes(marker), false);
});

test("an ordinary command skips version reads while a requested script lookup reads only Node declarations", onWindows, async t => {
  const { root, project, bind, inspect } = await workspace(t);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm.ps1"), "[IO.File]::WriteAllText('started.txt','script-body-must-stay-private')");
  environment(t, { PATH: bin + ";" + process.env.PATH });
  const manifest = join(project, "package.json");
  writeFileSync(manifest, JSON.stringify({
    engines: { node: ">=20 <23", npm: "^10.0", pnpm: "private-text" }, packageManager: "pnpm@9.4.1+sha512.fa10",
    scripts: { prepare: "private-text" }, description: "private-text",
  }));
  writeFileSync(join(project, ".nvmrc"), "lts/*\n");
  writeFileSync(join(project, ".python-version"), "3.10.2\n");
  // The normal file-change observer may hash a new file once. Warm that
  // snapshot before counting additional reads caused by a tool lookup.
  await captureFileSnapshot(project);
  const reads: string[] = [];
  const open = fs.open;
  fs.open = (...args) => {
    if ([manifest, join(project, ".nvmrc"), join(project, ".python-version")].includes(String(args[0]))) reads.push(String(args[0]));
    return open(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = open; syncBuiltinESMExports(); });
  const ordinary = await runTerminalCommand(await bind({ command: "[Console]::WriteLine('pnpm --version')" }));
  assert.equal(ordinary.stdout.trim(), "pnpm --version");
  assert.equal("toolResolution" in ordinary, false);
  assert.deepEqual(reads, []);
  const pending = await bind({ inspectTool: "pnpm.ps1" });
  await assert.rejects(runTerminalCommand(pending, undefined, null, {
    verifyWorkspaceTarget: async () => {
      if (getTerminalSession(pending.binding!.sessionId).exitCode !== null) throw new Error("Conversation changed workspaces");
    },
  }), /Conversation changed workspaces/);
  assert.deepEqual(reads, []);
  assert.equal(getTerminalSession(pending.binding!.sessionId).toolResolution, undefined);
  const result = await inspect("pnpm.ps1");
  assert.equal(result.toolResolution?.selected?.kind, "ExternalScript");
  assert.equal(result.toolResolution?.selected?.target, realpathSync.native(join(bin, "pnpm.ps1")));
  assert.equal(result.toolResolution?.selected?.pathSource, "launch");
  assert.deepEqual(result.toolResolution?.requirements, [
    { file: ".nvmrc", fields: { version: "lts/*" } },
    { file: "package.json", fields: {
      "engines.node": ">=20 <23", "engines.npm": "^10.0", "engines.pnpm": "unsupported", packageManager: "pnpm@9.4.1",
    } },
  ]);
  assert.deepEqual(new Set(reads), new Set([manifest, join(project, ".nvmrc")]));
  assert.equal(existsSync(join(project, "service", "started.txt")), false);
  assert.doesNotMatch(JSON.stringify(result), /private-text|script-body-must-stay-private|sha512\.fa10/);
});

test("a workspace change during the final snapshot discards pending inspection details", onWindows, async t => {
  const { bind, project } = await workspace(t);
  writeFileSync(join(project, ".nvmrc"), "22.5.1\n");
  const input = await bind({ inspectTool: "node" });
  const opendir = fs.opendir;
  let changed = false;
  fs.opendir = (...args) => {
    if (args[0] === project && getTerminalSession(input.binding!.sessionId).exitCode !== null) changed = true;
    return opendir(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.opendir = opendir; syncBuiltinESMExports(); });
  await assert.rejects(runTerminalCommand(input, undefined, null, {
    verifyWorkspaceTarget: async () => { if (changed) throw new Error("Workspace changed"); },
  }), /Workspace changed/);
  assert.equal(changed, true);
  assert.equal(getTerminalSession(input.binding!.sessionId).toolResolution, undefined);
});

test("aliases and functions stay distinct from an unloaded module in the current shell", onWindows, async t => {
  const { root, inspect } = await workspace(t);
  const alias = await inspect("gcm");
  assert.equal(alias.toolResolution?.selected?.kind, "Alias");
  assert.equal(alias.toolResolution?.selected?.target, "Get-Command");
  // Get-ChildItem's module need not be loaded for its built-in alias to exist.
  const unloadedAlias = await inspect("gci");
  assert.equal(unloadedAlias.toolResolution?.selected?.kind, "Alias");
  assert.equal(unloadedAlias.toolResolution?.selected?.target, "Get-ChildItem");
  const functionResult = await inspect("prompt");
  assert.equal(functionResult.toolResolution?.selected?.kind, "Function");
  assert.equal(functionResult.toolResolution?.selected?.target, undefined);
  assert.doesNotMatch(functionResult.stdout, /\$|\{|\}/);
  const modules = join(root, "modules");
  const fixture = join(modules, "UnloadedCommand");
  mkdirSync(fixture, { recursive: true });
  writeFileSync(join(fixture, "UnloadedCommand.psd1"),
    "@{ RootModule = 'UnloadedCommand.psm1'; ModuleVersion = '1.0'; FunctionsToExport = @('Get-RiaUnloadedCommand') }");
  writeFileSync(join(fixture, "UnloadedCommand.psm1"),
    "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'imported.txt'), 'imported'); function Get-RiaUnloadedCommand { 'from module' }");
  environment(t, { PSModulePath: modules + ";" + (process.env.PSModulePath ?? "") });
  const missing = await inspect("Get-RiaUnloadedCommand");
  assert.equal(missing.toolResolution?.selected, null);
  assert.deepEqual(missing.toolResolution?.shadowed, []);
  assert.deepEqual(missing.toolResolution?.variables, {});
  assert.match(missing.toolResolution!.scope, /current shell/);
  assert.equal(existsSync(join(fixture, "imported.txt")), false);
});

test("the selected Python follows the launch PATH even when an active environment matches the project", onWindows, async t => {
  const { root, inspect, bind, project } = await workspace(t);
  const outside = join(root, "shared tools"), active = join(root, "my venv"), scripts = join(active, "Scripts");
  const original = process.env.PATH;
  for (const [dir, version] of [[outside, "3.9.12"], [scripts, "3.12.2"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "python.cmd"), `@echo off\r\necho Python ${version}\r\n`);
  }
  writeFileSync(join(project, ".python-version"), "3.12.2\n");
  environment(t, { PATH: [outside, scripts, original].join(";"), VIRTUAL_ENV: active });
  const check = async (first: string, version: string) => {
    const info = (await inspect("python.cmd")).toolResolution!;
    assert.equal(info.selected?.target, join(first, "python.cmd"));
    assert.equal(info.variables.VIRTUAL_ENV.effective, "launch");
    assert.equal(info.requirements[0].fields?.version, "3.12.2");
    const run = await runTerminalCommand(await bind({ command: "& python.cmd --version" }));
    assert.equal(run.stdout.trim(), "Python " + version);
    return info;
  };
  const conflict = await check(outside, "3.9.12");
  assert.equal(conflict.selected?.locations?.includes("VIRTUAL_ENV"), false);
  assert.ok(conflict.shadowed[0].locations?.includes("VIRTUAL_ENV"));
  process.env.PATH = [scripts, outside, original].join(";");
  const updated = await check(scripts, "3.12.2");
  assert.ok(updated.selected?.locations?.includes("VIRTUAL_ENV"));
});

test("a proposed inspection retains the reviewed command, shell and directory until approval", onWindows, async t => {
  const { bind, validate, grant, project } = await workspace(t);
  for (const fields of [{}, { inspectTool: "Get-*" }, { inspectTool: "../python" }, { inspectTool: "node; exit" },
    { inspectTool: "node", command: "node --version" }, { inspectTool: "node", interactive: true },
    { inspectTool: "node", runInBackground: true }]) {
    assert.equal((await validate(fields)).success, false);
  }
  const input = await bind({ inspectTool: "node" });
  assert.match(input.command, /Get-Command.*'node'/);
  assert.deepEqual(await bind(input), input);
  const name = "runTerminalCommand";
  const exposed = { grantId: grant.id, cwd: "service", inspectTool: "node" };
  const call = { toolName: name, input: JSON.stringify(input) };
  assert.deepEqual(JSON.parse(sanitizeTerminalToolCall(call).input), exposed);
  const messages = projectTerminalInputs([{ role: "assistant", content: [
    { type: "tool-call", toolName: name, toolCallId: "inspect", input },
  ] }]);
  const part = messages[0].content[0];
  assert.ok(typeof part !== "string" && part.type === "tool-call");
  assert.deepEqual(part.input, exposed);
  await verifyTerminalApproval(input);
  assert.equal((await validate({ ...input, inspectTool: "python" })).success, false);
  await assert.rejects(verifyTerminalApproval({ ...input, cwd: "." }), { code: "FORBIDDEN" });
  await assert.rejects(verifyTerminalApproval({ ...input, binding: {
    ...input.binding, shell: { ...input.binding!.shell, id: "0".repeat(64) },
  } }), { code: "FORBIDDEN" });
  renameSync(join(project, "service"), join(project, "previous"));
  mkdirSync(join(project, "service"));
  await assert.rejects(runTerminalCommand(input), { code: "FORBIDDEN" });
  const pending = await bind({ inspectTool: "node" });
  await revokeGrant(grant.id);
  await assert.rejects(runTerminalCommand(pending), { code: "FORBIDDEN" });
});

test("requirement discovery stops at the workspace and never follows a linked or malformed manifest", async t => {
  const root = inspectionRoot(t, "ria-inspection-declarations-");
  const project = join(root, "app");
  mkdirSync(project);
  writeFileSync(join(root, ".nvmrc"), "22");
  writeFileSync(join(root, "package.json"), JSON.stringify({ engines: { node: ">=22" } }));
  assert.deepEqual(await projectRequirements(project, project, "npm"), []);
  await assert.rejects(projectRequirements(project, root, "npm"), { reason: "outside-grant" });
  linkSync(join(root, "package.json"), join(project, "package.json"));
  assert.deepEqual(await projectRequirements(project, project, "node"), [{ file: "package.json", unavailable: true }]);
  const nested = join(project, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "package.json"), "{broken");
  assert.deepEqual(await projectRequirements(project, nested, "pnpm"), [{ file: "nested/package.json", unavailable: true }]);
  const deep = join(project, ...Array(10).fill("sub"));
  mkdirSync(deep, { recursive: true });
  assert.deepEqual(await projectRequirements(project, deep, "node"), [
    { file: ".nvmrc", searchIncomplete: true }, { file: "package.json", searchIncomplete: true },
  ]);
  writeFileSync(join(project, "pyproject.toml"), "[tool.poetry.dependencies]\npython = '^3.11'\npython-dateutil = '^2.9'\n");
  assert.deepEqual(await projectRequirements(project, nested, "python"),
    [{ file: "pyproject.toml", fields: { "[tool.poetry.dependencies].python": "^3.11" } }]);
});

test("version files omit comments and bound every reported version independently of the manifest size", async t => {
  const root = inspectionRoot(t, "ria-inspection-versions-");
  writeFileSync(join(root, ".nvmrc"), "# staging notes\nv22.6.1  # internal-only\n");
  writeFileSync(join(root, ".python-version"), "3.11.9\n# internal-only\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@" + "8".repeat(4096) }));
  assert.deepEqual(await projectRequirements(root, root, "npm"), [
    { file: ".nvmrc", fields: { version: "v22.6.1" } },
    { file: "package.json", fields: { packageManager: "unsupported" } },
  ]);
  assert.deepEqual(await projectRequirements(root, root, "python"), [
    { file: ".python-version", fields: { version: "3.11.9" } },
  ]);
});

test("cancellation during the last manifest read discards its result", async t => {
  const root = inspectionRoot(t, "ria-inspection-cancel-");
  const file = join(root, "package.json");
  writeFileSync(file, JSON.stringify({ engines: { node: "20" } }));
  const controller = new AbortController();
  const open = fs.open;
  fs.open = async (...args) => {
    const handle = await open(...args);
    if (String(args[0]) === file) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); controller.abort(); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = open; syncBuiltinESMExports(); });
  await assert.rejects(projectRequirements(root, root, "node", controller.signal), { name: "AbortError" });
});

test("expanded script paths keep the first PATH source and environment location without rewriting the launch environment", async t => {
  const alias = "C:\\Users\\EXAMPL~1";
  const home = "C:\\Users\\Example User";
  const first = alias + "\\venv\\Scripts", duplicate = home + "\\venv\\Scripts";
  const launch = { PATH: first, VIRTUAL_ENV: '"' + alias + '\\venv"', PYTHONPATH: alias + "\\other" };
  const sources = mergeConfiguredTerminalEnvironment(launch, {
    PATH: { machine: { value: duplicate, expandable: false }, user: null },
  });
  const lookup = t.mock.method(fs, "realpath", async () => home);
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const target = duplicate + "\\python.ps1";
  const env = { ...sources.env, PATH: sources.search.join(";") };
  const result = await toolResolution("python.ps1", "ExternalScript|python.ps1|" + target, env,
    { ...sources, configuration: "read" }, []);
  assert.equal(result.selected?.target, target);
  assert.equal(result.selected?.pathSource, "launch");
  assert.deepEqual(result.selected?.locations, ["VIRTUAL_ENV"]);
  assert.deepEqual(env, { ...launch, PATH: first + ";" + duplicate });
  assert.deepEqual(lookup.mock.calls.map(call => String(call.arguments[0]).toLowerCase()), [alias.toLowerCase()]);
});

test("a failed DOS name lookup keeps literal matches and respects cancellation without resolving network shares", async t => {
  const controller = new AbortController();
  const entry = "C:\\TOOLCH~1\\bin";
  const launch = { PATH: "\\\\files\\SERVER~1;" + entry };
  const sources = mergeConfiguredTerminalEnvironment(launch, {});
  const lookup = t.mock.method(fs, "realpath", async () => { throw new Error("offline"); });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const inspect = () => toolResolution("node", "Application|node.exe|" + entry + "\\node.exe", sources.env,
    { ...sources, configuration: "read" }, [], controller.signal);
  assert.equal((await inspect()).selected?.pathSource, "launch");
  assert.equal(lookup.mock.callCount(), 1);
  lookup.mock.mockImplementation(async () => { controller.abort(); throw new Error("cancelled"); });
  await assert.rejects(inspect(), { name: "AbortError" });
});

test("launch, configured and unavailable environment sources remain distinguishable without values", async t => {
  const setting = (value: string) => ({ value, expandable: false });
  const sources = mergeConfiguredTerminalEnvironment({ Path: "C:\\bin", VIRTUAL_ENV: "" }, {
    PATH: { machine: setting("C:\\bin;C:\\sdk"), user: setting("C:\\sdk;C:\\user") },
    VIRTUAL_ENV: { machine: null, user: setting("unused") },
    NVM_HOME: { machine: setting("shared"), user: setting("override") },
    VOLTA_HOME: { machine: setting("default"), user: null },
  });
  assert.equal(sources.pathSource("C:\\BIN"), "launch");
  assert.equal(sources.pathSource("C:\\sdk"), "machine");
  assert.equal(sources.pathSource("C:\\user"), "user");
  assert.deepEqual(sources.variable("VIRTUAL_ENV"), { effective: "launch", empty: true, launch: true, user: true, machine: false });
  assert.equal(sources.variable("NVM_HOME").effective, "user");
  assert.equal(sources.variable("VOLTA_HOME").effective, "machine");
  assert.equal(sources.variable("PYENV_HOME").effective, "absent");
  const root = inspectionRoot(t, "ria-inspection-environment-");
  let unavailable: TerminalSources | undefined;
  const env = await resolveTerminalEnvironment(join(root, "missing-shell.exe"), sources.env, undefined, value => { unavailable = value; });
  assert.ok(unavailable);
  const info = await toolResolution("node", "Application|node.exe|C:\\WindowsApps\\node.exe", env, unavailable, []);
  assert.equal(info.configuration, "unavailable");
  assert.equal(info.variables.NVM_HOME.user, null);
  assert.equal(info.variables.NVM_HOME.machine, null);
  assert.equal(info.selected?.possibleAppAlias, true);
  assert.doesNotMatch(JSON.stringify(info), /override|default|shared|unused/);
});
