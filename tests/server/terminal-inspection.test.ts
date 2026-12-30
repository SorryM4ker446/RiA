import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { asSchema } from "ai";
import type { TerminalSources } from "@/lib/terminal/environment";
import { priorNodeInspection } from "../fixtures/terminal-inspection";
import { createTestDatabase } from "../helpers/database";
import { createTempDirectory } from "../helpers/temp-directory";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { mergeConfiguredTerminalEnvironment, resolveTerminalEnvironment } = await import("@/lib/terminal/environment");
const { getTerminalSession, runTerminalCommand, stopTerminalSession, verifyTerminalApproval } = await import("@/lib/terminal/runtime");
const { projectTerminalInputs, sanitizeTerminalToolCall } = await import("@/lib/terminal/model-input");
const { terminalResultForModel } = await import("@/lib/terminal/model-output");
const { historicalToolText } = await import("@/lib/chat/tool-history");
const { captureFileSnapshot } = await import("@/lib/terminal/file-changes");
const { toolResolution: resolveTools } = await import("@/lib/terminal/tool-resolution");
async function toolResolution(...args: Parameters<typeof resolveTools>) {
  const result = await resolveTools(...args);
  assert.ok(result && "selected" in result);
  return result;
}
const { readProjectFile } = await import("@/lib/project-files/service");
const { toolPart } = await import("@/lib/server/request-schemas");
const { terminalForTurn, terminalTool } = await import("@/tools/terminal");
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
  const tool = process.platform === "win32" ? await terminalForTurn() : terminalTool;
  const schema = asSchema(tool.modelInputSchema!);
  const validate = (input: object) => schema.validate!({ grantId: grant.id, cwd: "service", ...input });
  async function bind(input: object) {
    const result = await validate(input);
    if (!result.success) assert.fail("An ordinary foreground inspection should validate");
    return result.value;
  }
  async function lookup(inspectTool: string | string[], inspectVariables?: string[]) {
    const input = await bind({ inspectTool, ...(inspectVariables && { inspectVariables }) });
    const result = await runTerminalCommand(input);
    assert.equal(result.status, "completed", result.stderr);
    assert.equal(result.cwd, join(grant.realPath, "service"));
    assert.equal(result.shell, input.binding!.shell!.label);
    assert.equal(result.id, input.binding!.sessionId);
    assert.ok(result.toolResolution);
    assert.equal(result.toolResolution.runtimeVersion, "not probed");
    return result;
  }
  async function inspect(name: string, variables?: string[]) {
    const result = await lookup(name, variables);
    assert.ok(result.toolResolution && "selected" in result.toolResolution);
    return { ...result, toolResolution: result.toolResolution };
  }
  return { root, grant, project: grant.realPath, bind, validate, inspect, lookup };
}

test("PowerShell reports shadowing and only requested variable origins without starting a candidate", onWindows, async t => {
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
  const result = await inspect("python.cmd", ["virtual_env", "PYTHONPATH"]);
  const info = result.toolResolution!;
  assert.equal(info.selected?.kind, "Application");
  assert.equal(info.selected?.target, join(first, "python.cmd"));
  assert.equal(info.selected?.pathSource, "launch");
  assert.ok(info.selected?.locations?.includes("VIRTUAL_ENV"));
  assert.equal(info.shadowed[0]?.target, join(second, "python.cmd"));
  assert.equal("possibleManagerEntry" in info.shadowed[0], false);
  assert.equal(info.variables.VIRTUAL_ENV.effective, "launch");
  assert.equal(info.variables.PYTHONPATH.launch, true);
  assert.equal(info.variables.PYTHONPATH.user, null);
  assert.equal(info.variables.PYTHONPATH.machine, null);
  assert.deepEqual(Object.keys(info.variables), ["VIRTUAL_ENV", "PYTHONPATH"]);
  assert.equal("requirements" in info, false);
  assert.equal(existsSync(join(project, "service", "started.txt")), false);
  assert.deepEqual(result.fileChanges?.files, []);
  assert.equal(JSON.stringify(result).includes(marker), false);
});

test("ordinary commands and script lookups perform no additional project declaration reads", onWindows, async t => {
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
  assert.deepEqual(result.toolResolution?.variables, {});
  assert.equal("requirements" in result.toolResolution!, false);
  assert.deepEqual(reads, []);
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

test("project requirements, command lookup and runtime version are independently checked", onWindows, async t => {
  const { root, inspect, bind, project, grant } = await workspace(t);
  const outside = join(root, "shared tools"), active = join(root, "my venv"), scripts = join(active, "Scripts");
  const original = process.env.PATH;
  for (const [dir, version] of [[outside, "3.9.12"], [scripts, "3.12.2"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "python.cmd"), `@echo off\r\necho Python ${version}\r\n`);
  }
  writeFileSync(join(project, ".python-version"), "3.12.2\n");
  environment(t, { PATH: [outside, scripts, original].join(";"), VIRTUAL_ENV: active });
  const read = (path: string) => readProjectFile({ grantId: grant.id, path, startLine: 1, lineCount: 1 });
  await assert.rejects(read("service/.python-version"), { reason: "not-found" });
  assert.equal((await read(".python-version")).lines[0].text, "3.12.2");
  const check = async (first: string, version: string) => {
    const info = (await inspect("python.cmd", ["VIRTUAL_ENV"])).toolResolution!;
    assert.equal(info.selected?.target, join(first, "python.cmd"));
    assert.equal(info.variables.VIRTUAL_ENV.effective, "launch");
    assert.equal("requirements" in info, false);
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

test("only bounded, distinct non-sensitive names may accompany an inspection", async t => {
  const { bind, validate } = await workspace(t);
  const preview = await bind({ inspectTool: "node" });
  for (const fields of [{}, { inspectTool: "Get-*" }, { inspectTool: "../python" }, { inspectTool: "node; exit" },
    { inspectTool: "node", command: "node --version" }, { inspectTool: "node", interactive: true },
    { inspectTool: "node", command: preview.command }, { inspectTool: "node", deliverables: ["result.txt"] },
    { inspectTool: "node", runInBackground: true }]) {
    assert.equal((await validate(fields)).success, false);
  }
  for (const inspectTool of [[], ["node", "NODE"], ["ok", "../cmd"], ["node", "Get-*"], ["ok", "exit'"], ["ok", "a,b"],
    Array.from({ length: 9 }, (_, i) => "tool" + i)]) {
    assert.equal((await validate({ inspectTool })).success, false);
  }
  for (const inspectVariables of [[], ["PATH", "path"], ["HOME\nexit"], ["env:NAME"], ["JAVA_HOME", "java_home"],
    ["JAVA_HOME", "ACCESS_TOKEN"], ["app_runtime"], ["RIA_CONFIG"], ["NODE_OPTIONS"], ["Database_Url"],
    ["OPENAI_BASE_URL"], ["local_handshake_code"], ["MEDIA_DIRECTORY"], ["EMBEDDING_MODEL_ID"], ["LEGACY_VIDEO_DIRECTORY"],
    ["custom_secret"], ["Z".repeat(81)], Array.from({ length: 9 }, (_, i) => "SDK_" + i)]) {
    assert.equal((await validate({ inspectTool: "node", inspectVariables })).success, false);
  }
  assert.equal((await validate({ command: "Get-Command node", inspectVariables: ["JAVA_HOME"] })).success, false);
  assert.equal((await validate({ command: "Get-Command node", inspectVariables: ["PATH"] })).success, false);
  assert.equal((await bind({ inspectTool: "node", inspectVariables: ["pAtH"] })).command, preview.command);
  assert.equal((await validate({ ...preview, deliverables: ["file"] })).success, false);
  const valid = await validate({ inspectTool: "node", inspectVariables: Array.from({ length: 8 }, (_, i) => "SDK_" + i) });
  assert.equal(valid.success, true);
});

test("one foreground lookup keeps overlapping names, misses and PATH sources separate", onWindows, async t => {
  const { root, project, lookup, bind, inspect } = await workspace(t);
  const name = "打包+local";
  const dirs = [join(root, "tools"), join(root, "other")];
  for (const dir of dirs) {
    mkdirSync(dir);
    writeFileSync(join(dir, name + ".cmd"), "@echo started>started.txt\r\n");
  }
  environment(t, { PATH: [...dirs, process.env.PATH].join(";"), JAVA_HOME: dirs[0] });
  const names = [name, "Get-RiaMissingCommand", name + ".cmd", "gcm"];
  const input = await bind({ inspectTool: names, inspectVariables: ["pAtH", "java_home"] });
  assert.ok(input.command.startsWith(`# Inspect ${names.join(", ")} resolution and PATH sources and variable sources for JAVA_HOME\n`));
  for (const inspectTool of [[...names].reverse(), names.slice(1), [...names, "other"]]) {
    await assert.rejects(verifyTerminalApproval({ ...input, inspectTool }));
  }
  const result = await lookup(names, ["pAtH", "java_home"]);
  const info = result.toolResolution;
  assert.ok(info && "tools" in info);
  assert.deepEqual(Object.keys(info.variables), ["JAVA_HOME"]);
  assert.equal(info.variables.JAVA_HOME.effective, "launch");
  assert.deepEqual(info.tools.map(item => item.name), names);
  assert.equal(info.tools[0].selected?.pathSource, "launch");
  assert.deepEqual(info.tools[0].selected?.locations, ["JAVA_HOME"]);
  assert.equal(info.tools[0].shadowed[0].target, join(dirs[1], name + ".cmd"));
  assert.equal(info.tools[1].selected, null);
  assert.deepEqual(info.tools[2].selected, info.tools[0].selected);
  assert.equal(info.tools[3].selected?.kind, "Alias");
  const single = await inspect(name, ["JAVA_HOME"]);
  assert.deepEqual(single.toolResolution.selected, info.tools[0].selected);
  assert.deepEqual(single.toolResolution.shadowed, info.tools[0].shadowed);
  assert.equal(existsSync(join(project, "service", "started.txt")), false);
  for (const output of [single, result]) {
    assert.match(output.stdout, /Application\|/);
    const { stdout, ...receipt } = output;
    const projected = terminalResultForModel(output);
    assert.deepEqual(projected, receipt);
    assert.equal(getTerminalSession(output.id).stdout, stdout);
    for (const saved of [output, projected]) {
      const history = historicalToolText({ type: "tool-runTerminalCommand", toolCallId: "lookup",
        state: "output-available", input: { inspectTool: name }, output: saved });
      assert.ok(history.includes(name));
      assert.match(history, /pathSource/);
      assert.doesNotMatch(history, /Application\|/);
    }
  }
});

test("incomplete lookups never invent a miss or remove unrelated output", async () => {
  const sources = { ...mergeConfiguredTerminalEnvironment({}, {}), configuration: "read" as const };
  const row = "Alias|gcm|Get-Command";
  const query = { name: ["gcm", "missing"], cwd: "C:\\project" };
  for (const stdout of ["[gcm]\n" + row, "[gcm]\n" + row + "\n[missing]", "[missing]\n" + row + "\n[gcm]\n" + row]) {
    assert.equal(await resolveTools(query, stdout, sources.env, sources), undefined);
  }
  const info = await toolResolution({ name: "gcm", cwd: query.cwd }, row, sources.env, sources);
  const saved = { status: "completed", exitCode: 0, stdout: row, stderr: "warning", toolResolution: info };
  assert.deepEqual(terminalResultForModel(saved), { status: "completed", exitCode: 0, stderr: "warning", toolResolution: info });
  for (const extra of [{ status: "stopped" }, { exitCode: 1 }, { truncated: true }, { stdout: row + "\nother output" },
    { toolResolution: { tools: [null] } }, { toolResolution: undefined }]) {
    const raw = { ...saved, ...extra };
    assert.deepEqual(terminalResultForModel(raw), "truncated" in extra ? { ...raw, modelOutputOmitted: true } : raw);
  }
});

test("a large batch keeps the first match per name within the model preview", async () => {
  const { TERMINAL_LIMITS } = await import("@/lib/terminal/schema");
  const dirs = Array.from({ length: 8 }, (_, i) => "C:\\" + "kits\\".repeat(42) + i);
  const names = Array.from({ length: 8 }, (_, i) => "compiler-" + i);
  const sources = { ...mergeConfiguredTerminalEnvironment({ PATH: dirs.join(";") }, {}), configuration: "read" as const };
  const stdout = names.flatMap(name => [`[${name}]`, ...dirs.map(dir => `Application|${name}.exe|${dir}\\${name}.exe`)]).join("\n");
  const info = await resolveTools({ name: names, cwd: "C:\\project" }, stdout, sources.env, sources);
  assert.ok(info && "tools" in info && Buffer.byteLength(JSON.stringify(info)) > TERMINAL_LIMITS.modelOutputBytes);
  const shown = terminalResultForModel({ status: "completed", exitCode: 0, stdout, toolResolution: info });
  assert.deepEqual(shown, { status: "completed", exitCode: 0, modelOutputOmitted: true,
    toolResolution: { ...info, tools: info.tools.map(item => ({ ...item, shadowed: [], moreMatches: true })) } });
  assert.equal(info.tools[0].shadowed.length, 7);
  assert.ok(Buffer.byteLength(JSON.stringify(shown)) < TERMINAL_LIMITS.modelOutputBytes);
});

test("a proposed inspection retains the reviewed command, shell and directory until approval", onWindows, async t => {
  const { bind, validate, grant, project } = await workspace(t);
  const input = await bind({ inspectTool: "node", inspectVariables: ["node_path", "STUDIO_ROOT"] });
  assert.match(input.command, /^# .*NODE_PATH, STUDIO_ROOT\n/);
  assert.match(input.command, /Get-Command.*'node'/);
  for (const inspectVariables of [undefined, ["NODE_PATH"], ["STUDIO_ROOT", "JAVA_HOME"]]) {
    const changed = { ...input, inspectVariables };
    assert.equal((await validate(changed)).success, false);
    await assert.rejects(verifyTerminalApproval(changed));
    await assert.rejects(runTerminalCommand(changed));
  }
  assert.deepEqual(await bind(input), input);
  const name = "runTerminalCommand";
  const exposed = { grantId: grant.id, cwd: "service", inspectTool: "node", inspectVariables: ["NODE_PATH", "STUDIO_ROOT"] };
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

test("a fresh preview for different variables cannot reuse the original approval", async t => {
  const { bind } = await workspace(t);
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { claimToolApproval } = await import("@/lib/chat/store");
  const input = await bind({ inspectTool: "build.cmd" });
  const expanded = await bind({ inspectTool: "build.cmd", inspectVariables: ["SDK_HOME"] });
  const batch = await bind({ inspectTool: ["build.cmd", "build.exe"] });
  const chat = await db.chat.create({ data: { title: "Inspection scope" } });
  const part = { type: "tool-runTerminalCommand" as const, toolCallId: "lookup", state: "approval-requested" as const,
    input, approval: { id: "lookup-approval" } };
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "pending",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ ...part, toolName: "runTerminalCommand" }] }) } });
  const approve = (request: typeof input) => claimToolApproval(chat.id, {
    id: "pending", role: "assistant", parts: [{ ...part, input: request, state: "approval-responded", approval: { ...part.approval, approved: true } }],
  });
  await assert.rejects(approve({ ...expanded, binding: input.binding }), { code: "VALIDATION_ERROR" });
  await assert.rejects(approve({ ...batch, binding: input.binding }), { code: "VALIDATION_ERROR" });
  await approve(input);
});

test("prior inspection previews survive as history without authorizing another lookup", async t => {
  const { bind, grant } = await workspace(t);
  const pending = await bind({ inspectTool: "node" });
  const legacy = { ...pending, command: priorNodeInspection };
  const partBeforeUpgrade = { type: "tool-runTerminalCommand", toolCallId: "prior", state: "approval-requested",
    input: legacy, approval: { id: "requested" } };
  assert.deepEqual(toolPart.parse(partBeforeUpgrade), partBeforeUpgrade);
  assert.equal(toolPart.safeParse({ ...partBeforeUpgrade, input: { ...legacy, command: legacy.command + "\nexit" } }).success, false);
  assert.equal(toolPart.safeParse({ ...partBeforeUpgrade, input: { ...legacy, inspectVariables: ["SDK_HOME"] } }).success, false);
  assert.deepEqual(JSON.parse(sanitizeTerminalToolCall({ toolName: "runTerminalCommand", input: JSON.stringify(legacy) }).input),
    { grantId: grant.id, cwd: "service", inspectTool: "node" });
  await assert.rejects(verifyTerminalApproval(legacy));
  await assert.rejects(runTerminalCommand(legacy));
});

test("unfamiliar tools and settings use the same rules as established toolchains", async () => {
  const home = "D:\\Tool Kits\\studio";
  const bin = home + "\\bin";
  const setting = (value: string) => ({ value, expandable: false });
  const merged = mergeConfiguredTerminalEnvironment({ PATH: bin, JAVA_HOME: home }, {
    STUDIO_ROOT: { machine: setting(home), user: null },
    STUDIO_SEARCH: { machine: setting(home + ";D:\\private"), user: null },
    LOCAL_ONLY: { user: setting("ignored"), machine: null },
  });
  const names = ["STUDIO_ROOT", "STUDIO_SEARCH", "LOCAL_ONLY", "JAVA_HOME"];
  for (const name of ["java.exe", "my-studio+cli.cmd", "node.exe", "python.exe"]) {
    const stdout = "Application|" + name + "|" + bin + "\\" + name;
    const sources = { ...merged, configuration: "read" as const };
    const query = { name, cwd: "D:\\project" };
    const basic = await toolResolution(query, stdout, merged.env, sources);
    assert.deepEqual(basic.variables, {});
    assert.deepEqual(basic.selected?.locations, []);
    const info = await toolResolution({ ...query, variables: names }, stdout, merged.env, sources);
    assert.deepEqual(info.selected?.locations, ["STUDIO_ROOT", "JAVA_HOME"]);
    assert.equal(info.variables.STUDIO_ROOT.effective, "machine");
    assert.equal(info.variables.STUDIO_SEARCH.effective, "machine");
    assert.deepEqual(info.variables.LOCAL_ONLY, { effective: "absent", empty: false, launch: false, user: true, machine: false });
    assert.equal(info.variables.JAVA_HOME.effective, "launch");
    assert.doesNotMatch(JSON.stringify(info), /private|ignored/);
  }
});

test("directory metadata accepts UNC roots, ignores malformed settings and treats omission markers as separate lines", async t => {
  const share = "\\\\server\\Tools~1";
  const bin = share + "\\More matches omitted";
  const env = { PATH: bin, SDK_ROOT: share, BROKEN: '"C:\\tools', SDK_LIST: "C:\\tools;C:\\other" };
  const sources = { ...mergeConfiguredTerminalEnvironment(env, {}), configuration: "read" as const };
  const lookup = t.mock.method(fs, "realpath", async () => assert.fail("No network lookup"));
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const line = "Application|pack.exe|" + bin + "\\pack.exe\r\nApplication|pack.exe|C:\\tools\\bin\\pack.exe";
  const query = { name: "pack.exe", cwd: "C:\\project", variables: ["SDK_ROOT", "BROKEN", "SDK_LIST"] };
  const inspect = (stdout: string) => toolResolution(query, stdout, sources.env, sources);
  const info = await inspect(line);
  assert.equal(info.moreMatches, false);
  assert.deepEqual(info.selected?.locations, ["SDK_ROOT"]);
  assert.deepEqual(info.shadowed[0].locations, []);
  assert.equal(info.variables.BROKEN.effective, "launch");
  assert.equal((await inspect(line + "\r\nMore matches omitted\r\n")).moreMatches, true);
  assert.equal(lookup.mock.callCount(), 0);
});

test("relative launch entries precede an equivalent machine path for relative and absolute results", async () => {
  const cwd = "D:\\project\\sub";
  const bin = cwd + "\\tools";
  const merged = mergeConfiguredTerminalEnvironment({ PATH: ";tools", SDK: bin }, {
    PATH: { machine: { value: bin, expandable: false }, user: null },
  });
  const env = { ...merged.env, PATH: merged.search.join(";") };
  for (const target of ["tools\\run.cmd", bin + "\\run.cmd"]) {
    const info = await toolResolution({ name: "run.cmd", cwd, variables: ["SDK"] }, "Application|run.cmd|" + target, env,
      { ...merged, configuration: "read" });
    assert.equal(info.selected?.pathSource, "launch");
    assert.deepEqual(info.selected?.locations, ["SDK"]);
  }
  assert.equal(env.PATH, ";tools;" + bin);
  const info = await toolResolution({ name: "run", cwd },
    ["Application|run.cmd|tools\\run.cmd", "Application|run.cmd|" + bin + "\\run.cmd", "Application|run.exe|" + bin + "\\run.exe"].join("\n"),
    env, { ...merged, configuration: "read" });
  assert.equal(info.selected?.target, "tools\\run.cmd");
  assert.deepEqual(info.shadowed.map(match => match.target), [bin + "\\run.exe"]);
});

test("relative search entries use the approved cwd for both lookup and attribution", onWindows, async t => {
  const { project, inspect } = await workspace(t);
  const bin = join(project, "service", "local-tools");
  mkdirSync(bin);
  const name = "project-only-builder.cmd";
  writeFileSync(join(bin, name), "@echo off\r\n");
  environment(t, { PATH: ".\\local-tools;" + process.env.PATH, JAVA_HOME: bin });
  const info = (await inspect(name, ["JAVA_HOME"])).toolResolution!;
  assert.equal(info.selected?.pathSource, "launch");
  assert.deepEqual(info.selected?.locations, ["JAVA_HOME"]);
});

test("an unfamiliar command can shadow a wrapper without executing either one", onWindows, async t => {
  const { root, project, inspect } = await workspace(t);
  const first = join(root, "自定义工具"), second = join(root, "fallback");
  const name = "打包-check+local.cmd";
  for (const dir of [first, second]) {
    mkdirSync(dir);
    writeFileSync(join(dir, name), "@echo off\r\necho started>started.txt\r\n");
  }
  environment(t, { PATH: [first, second, process.env.PATH].join(";"), JAVA_HOME: second });
  const info = (await inspect(name, ["JAVA_HOME"])).toolResolution!;
  assert.equal(info.selected?.target, join(first, name));
  assert.equal(info.selected?.pathSource, "launch");
  assert.deepEqual(info.selected?.locations, []);
  assert.equal(info.shadowed[0]?.target, join(second, name));
  assert.deepEqual(info.shadowed[0]?.locations, ["JAVA_HOME"]);
  assert.equal(existsSync(join(project, "service", "started.txt")), false);
});

test("stopping a lookup after PowerShell exits discards pending inspection details", onWindows, async t => {
  const { bind } = await workspace(t);
  const input = await bind({ inspectTool: "gcm", inspectVariables: ["JAVA_HOME"] });
  const id = input.binding!.sessionId;
  const result = await runTerminalCommand(input, undefined, null, {
    verifyWorkspaceTarget: async () => {
      if (getTerminalSession(id).exitCode !== null) stopTerminalSession(id);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, "stopped");
  assert.equal(result.toolResolution, undefined);
  assert.equal(getTerminalSession(id).toolResolution, undefined);
});

test("withdrawing a grant after PowerShell exits prevents returning the lookup output", onWindows, async t => {
  const { bind, grant } = await workspace(t);
  const input = await bind({ inspectTool: "gcm" });
  const id = input.binding!.sessionId;
  let revoked = false;
  await assert.rejects(runTerminalCommand(input, undefined, null, {
    verifyWorkspaceTarget: async () => {
      if (getTerminalSession(id).exitCode === null || revoked) return;
      revoked = true;
      await revokeGrant(grant.id);
    },
  }), { code: "FORBIDDEN" });
  assert.equal(revoked, true);
  assert.equal(getTerminalSession(id).toolResolution, undefined);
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
  const result = await toolResolution({ name: "python.ps1", cwd: home, variables: ["VIRTUAL_ENV"] },
    "ExternalScript|python.ps1|" + target, env, { ...sources, configuration: "read" });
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
  const inspect = () => toolResolution({ name: "node", cwd: "C:\\project" }, "Application|node.exe|" + entry + "\\node.exe", sources.env,
    { ...sources, configuration: "read" }, controller.signal);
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
  const info = await toolResolution({ name: "node", cwd: root, variables: ["NVM_HOME"] },
    "Application|node.exe|C:\\WindowsApps\\node.exe", env, unavailable);
  assert.equal(info.configuration, "unavailable");
  assert.equal(info.variables.NVM_HOME.user, null);
  assert.equal(info.variables.NVM_HOME.machine, null);
  assert.equal(info.selected?.possibleAppAlias, true);
  assert.doesNotMatch(JSON.stringify(info), /override|default|shared|unused/);
});
