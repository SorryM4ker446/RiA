import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deliveryEvidence } from "@/lib/chat/finish-reason";
import { checkArtifact, compareFileSnapshots, type FileSnapshot } from "@/lib/terminal/file-changes";
import { collectEditedFiles } from "@/lib/terminal/file-change-summary";
import { projectTerminalInputs } from "@/lib/terminal/model-input";
import { terminalResultForModel } from "@/lib/terminal/model-output";
import { terminalInputSchema } from "@/lib/terminal/schema";
import { createTestDatabase } from "../helpers/database";

const path = "out/data.bin", name = "folder", bytes = Buffer.from([0, 254, 255, 42]);
const digest = createHash("sha256").update(bytes).digest("hex");
const version = { bytes: bytes.length, hash: digest, modified: 12, changed: 12 };
const snapshot = (overrides = {}): FileSnapshot => ({ files: new Map([[path, { ...version, ...overrides }]]), complete: true });
const changes = compareFileSnapshots({ files: new Map(), complete: true }, snapshot());
const ok = { status: "completed" as const, exitCode: 0, stdout: "tested\r\n" + digest.toUpperCase() + "\r\n",
  truncated: false, fileChanges: { files: [], complete: true } };
const receipt = checkArtifact(path, snapshot(), snapshot(), ok);

test("validation binds the only full digest to a stable nonempty artifact", () => {
  assert.deepEqual(receipt, { path, status: "matched", hash: digest.slice(0, 16), bytes: bytes.length });
  assert.deepEqual(checkArtifact(".\\out\\data.bin", snapshot(), snapshot(), ok), receipt);
  for (const stdout of ["ok", digest.slice(0, 16), "0".repeat(64), digest + "\n" + digest, "test " + digest]) {
    assert.equal(checkArtifact(path, snapshot(), snapshot(), { ...ok, stdout }).status, "digest-mismatch");
  }
  for (const change of [{ hash: "f".repeat(64) }, { bytes: 11 }, { modified: 11 }, { changed: 11 }]) {
    assert.equal(checkArtifact(path, snapshot(change), snapshot(), ok).status, "changed");
  }
  for (const result of [{ ...ok, exitCode: 1 }, { ...ok, status: "stopped" as const }, { ...ok, truncated: true },
    { ...ok, fileChanges: { files: [], complete: false } }]) {
    assert.equal(checkArtifact(path, snapshot(), snapshot(), result).status, "unavailable");
  }
  assert.equal(checkArtifact(path, snapshot(), snapshot({ bytes: 0 }), ok).status, "unavailable");
  assert.equal(checkArtifact(path, snapshot({ hash: undefined }), snapshot(), ok).status, "unavailable");
  assert.equal(checkArtifact(path, { ...snapshot(), complete: false }, snapshot(), ok).status, "unavailable");
  assert.equal(checkArtifact("another", snapshot(), snapshot(), ok).status, "unavailable");
});

test("each output retains its own version alongside other changes without exposing full file digests", () => {
  const after = snapshot();
  const textDigest = createHash("sha256").update("a\nb\n").digest("hex");
  after.files.set("file.txt", { ...version, hash: textDigest, lines: 2 });
  const batch = compareFileSnapshots({ files: new Map(), complete: true }, after);
  assert.deepEqual(batch.files.map(file => file.after?.hash), [digest.slice(0, 16), textDigest.slice(0, 16)]);
  const output = { ...ok, stdout: "", fileChanges: batch };
  const shown = terminalResultForModel(output);
  assert.match(JSON.stringify(shown), /verifyFile/);
  assert.doesNotMatch(JSON.stringify(shown), new RegExp(digest));
  assert.doesNotMatch(JSON.stringify(shown), new RegExp(textDigest));
  assert.ok(!("fileCheckHint" in output));
  assert.deepEqual(terminalResultForModel(ok), ok);
});

test("a validator needs a relative workspace target and a separate foreground execution", () => {
  const input = { command: "inspect", grantId: name, verifyFile: path };
  assert.ok(terminalInputSchema.safeParse(input).success);
  for (const verifyFile of ["", "C:\\tmp\\a", "/usr/bin/x", "..", "../x", "a/../b", ".//etc", "\\\\share\\a", "a:b", "."]) {
    assert.equal(terminalInputSchema.safeParse({ ...input, verifyFile }).success, false, verifyFile);
  }
  for (const extra of [{ interactive: true }, { runInBackground: true }, { inspectTool: "node" }]) {
    assert.equal(terminalInputSchema.safeParse({ ...input, ...extra }).success, false);
  }
});

const time = (seconds: number) => new Date(1000 * seconds).toISOString();
function run(id: string, start: number, verify: boolean, grantId = name, revision = "v1") {
  return { toolName: "runTerminalCommand", state: "output-available",
    input: { binding: { grantId, sessionId: id, revision }, grantId, command: verify ? "test" : "build", ...(verify ? { verifyFile: path } : {}) },
    output: { ...ok, id, grantId, cwd: "D:\\project", startedAt: time(start), finishedAt: time(start + 2),
      ...(verify ? { fileCheck: receipt } : { fileChanges: changes }) } };
}
const build = run("build", 1, false), check = run("test", 4, true);
const verified = (output: object) => ({ ...check, output: { ...check.output, ...output } });
const plan = (paths?: string[]) => ({ toolName: "updatePlan", state: "output-available",
  input: { items: [{ content: "Deliver", status: "completed" }], ...(paths && { deliverables: { grantId: name, paths } }) },
  output: { total: 1, completed: 1, current: null } });

test("declared outputs keep observational changes visible without making them all deliverables", () => {
  const side = "other.bin";
  const files = [...changes.files, { ...changes.files[0], path: side }];
  const produce = (deliverables?: string[]) => ({
    ...build, input: { ...build.input, deliverables }, output: { ...build.output, fileChanges: { complete: true, files } },
  });
  const scoped = produce(["./" + path]);
  assert.deepEqual(collectEditedFiles([{ ...scoped, type: "tool-runTerminalCommand" }]).files.map(file => file.path).sort(),
    [path, side].sort());
  assert.equal(deliveryEvidence([scoped, check]).delivery, "reported");
  for (const outputs of [undefined, [path, side], [path, "missing"], [side]]) {
    assert.equal(deliveryEvidence([produce(outputs), check]).delivery, "unverified");
  }
  const sideRead = { toolName: "readProjectFile", state: "output-available",
    output: { grantId: name, path: side, grantRevision: "v1", status: "ok", hash: digest.slice(0, 16), lines: [{ text: "content" }] } };
  assert.equal(deliveryEvidence([produce([path, side]), check, sideRead]).delivery, "reported");
  const incidental = [plan([side]), scoped, check];
  assert.equal(deliveryEvidence([...incidental, sideRead]).delivery, "unverified");
  const validateSide = run("validate-side", 7, true);
  assert.equal(deliveryEvidence([...incidental, { ...validateSide, input: { ...validateSide.input, verifyFile: side },
    output: { ...validateSide.output, fileCheck: { ...receipt, path: side } } }]).delivery, "unverified");
  assert.equal(deliveryEvidence([plan([side]), produce([path, side]), check, sideRead]).delivery, "reported");
  const replacement = run("other", 8, false);
  assert.equal(deliveryEvidence([scoped, check, { ...replacement, input: { ...replacement.input, deliverables: [path] },
    output: { ...replacement.output, fileChanges: { complete: true, files: [] } } }]).delivery, "unverified");
  for (const after of [null, { bytes: 4, hash: "d".repeat(16) }]) {
    const later = { ...replacement, output: { ...replacement.output, fileChanges: { complete: true, files: [{ path, after }] } } };
    assert.equal(deliveryEvidence([scoped, check, later]).delivery, "unverified");
  }
  for (const output of [{ grantRevision: "v2" }, { fileChanges: { complete: false, files } }, { fileChanges: undefined }]) {
    assert.equal(deliveryEvidence([{ ...scoped, output: { ...scoped.output, ...output } }, check]).delivery, "unverified");
  }
});

test("missing outputs require a later write even when a background exit arrives out of order", () => {
  const producer = (id: string, start: number, changed: boolean) => {
    const call = run(id, start, false);
    return { ...call, input: { ...call.input, deliverables: [path] },
      output: { ...call.output, fileChanges: changed ? changes : ok.fileChanges } };
  };
  const missing = producer("missing", 7, false);
  const finalCheck = run("confirmed", 14, true);
  const fixed = producer("repair", 10, true);
  assert.equal(deliveryEvidence([missing, fixed, finalCheck]).delivery, "reported");
  const failed = { ...missing, output: { ...missing.output, status: "failed", exitCode: 1 } };
  const retry = run("retry", 10, false);
  const noWrite = { ...retry, output: { ...retry.output, fileChanges: ok.fileChanges } };
  assert.equal(deliveryEvidence([build, check, failed, noWrite]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, check, failed, fixed, finalCheck]).delivery, "reported");
  const started = { ...missing, input: { ...missing.input, runInBackground: true },
    output: { ...missing.output, status: "running", finishedAt: null, exitCode: null, fileChanges: undefined } };
  const end = { toolName: "checkTerminalCommand", state: "output-available",
    input: { id: missing.output.id }, output: missing.output };
  for (const start of [4, 8, 9, 10]) {
    const repaired = producer("repair", start, true);
    const expected = start > 9 ? "reported" : "unverified";
    assert.equal(deliveryEvidence([started, repaired, finalCheck, end]).delivery, expected);
    assert.equal(deliveryEvidence([started, end, repaired, finalCheck]).delivery, expected);
  }
  const changedGrant = run("renewed", 10, false, name, "v2");
  assert.equal(deliveryEvidence([missing, changedGrant, run("renewed-check", 14, true, name, "v2")]).delivery, "unverified");
});

test("a later reply uses only the checked background session's declared outputs and authorization", () => {
  const side = "other.bin";
  const files = [...changes.files, { ...changes.files[0], path: side }];
  const exit = (extra: object) => ({
    toolName: "checkTerminalCommand", state: "output-available", input: { id: build.output.id },
    output: { ...build.output, background: true, grantRevision: "v1", deliverables: [path],
      fileChanges: { complete: true, files }, ...extra },
  });
  for (const historical of [false, true]) {
    const finished = exit({ historical });
    assert.equal(deliveryEvidence([finished]).delivery, "unverified");
    assert.equal(deliveryEvidence([finished, check]).delivery, "reported");
    assert.equal(deliveryEvidence([plan([side]), finished, check]).delivery, "unverified");
    assert.equal(deliveryEvidence([finished, run("new", 4, true, name, "v2")]).delivery, "unverified");
  }
  for (const changed of [{ grantRevision: undefined }, { grantId: undefined }, { id: "another" },
    { deliverables: [path, side] }, { deliverables: ["../other"] }, { fileChanges: ok.fileChanges }]) {
    assert.equal(deliveryEvidence([exit(changed), check]).delivery, "unverified");
  }
  // A legacy check without a declaration still requires all observed changes.
  assert.equal(deliveryEvidence([exit({ deliverables: undefined }), check]).delivery, "unverified");
  assert.equal(deliveryEvidence([exit({ deliverables: undefined, fileChanges: changes }), check]).delivery, "reported");
});

test("a progress receipt cannot establish a required write or turn an unrelated read into a producer", () => {
  const read = { toolName: "listProjectDirectory", state: "output-available", output: { status: "ok", entries: [] } };
  assert.equal(deliveryEvidence([plan()]).delivery, "reported");
  assert.equal(deliveryEvidence([plan(), read]).delivery, "reported");
  assert.equal(deliveryEvidence([plan([path]), read]).delivery, "unverified");
  assert.equal(deliveryEvidence([plan([path]), plan(), read]).delivery, "unverified");
  assert.equal(deliveryEvidence([plan([path]), { ...plan(), input: { ...plan().input, deliverables: null } }]).delivery, "reported");
  assert.equal(deliveryEvidence([plan([path]), check]).delivery, "unverified");
  assert.equal(deliveryEvidence([plan([path]), build, check]).delivery, "reported");
  assert.equal(deliveryEvidence([build, check, plan([path, "another"])]).delivery, "unverified");
  assert.equal(deliveryEvidence([{ ...plan(), output: undefined }, read]).delivery, "unverified");
  assert.equal(deliveryEvidence([{ ...plan(), state: "output-denied" }, read]).delivery, "blocked");
  assert.equal(deliveryEvidence([{ ...plan(), input: { items: [{ content: "Deliver", status: "pending" }] },
    output: { total: 1, completed: 0 } }, read]).delivery, "unverified");
});

test("a stale same-size text read cannot finish a mixed terminal delivery", () => {
  const after = snapshot();
  const hash = createHash("sha256").update("a\nb\n").digest("hex");
  after.files.set("file.txt", { ...version, hash, lines: 2 });
  const fileChanges = compareFileSnapshots({ files: new Map(), complete: true }, after);
  const producer = { ...build, output: { ...build.output, fileChanges } };
  const read = (hash: string) => ({ toolName: "readProjectFile", state: "output-available",
    output: { path: "file.txt", grantId: name, grantRevision: "v1", hash, status: "ok", lines: [{ text: "a" }] } });
  const stale = read(createHash("sha256").update("a\nc\n").digest("hex").slice(0, 16));
  assert.equal(deliveryEvidence([producer, check, stale]).delivery, "unverified");
  assert.equal(deliveryEvidence([producer, check, stale, read(hash.slice(0, 16))]).delivery, "reported");
});

test("delivery needs a later validation of the current file from the original authorization", () => {
  assert.equal(deliveryEvidence([build]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, check]).delivery, "reported");
  const others = [
    run("test", 4, true, "another"), run("test", 4, true, name, "v2"), run("test", 2, true),
    verified({ cwd: "D:\\other" }), verified({ fileCheck: { ...receipt, hash: "0".repeat(16) } }),
    verified({ fileCheck: { ...receipt, bytes: 99 } }), verified({ fileCheck: { ...receipt, path: "other" } }),
    verified({ fileCheck: undefined }), verified({ status: "failed" }), verified({ truncated: true }),
    verified({ finishedAt: time(1) }), verified({ startedAt: "invalid" }),
    verified({ fileChanges: { files: [], complete: false } }), verified({ id: "other" }),
  ];
  for (const other of others) assert.equal(deliveryEvidence([build, other]).delivery, "unverified");
  assert.equal(deliveryEvidence([check, build]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, check, run("later", 8, false)]).delivery, "unverified");
  const mismatch = verified({ fileCheck: { path, status: "digest-mismatch" } });
  assert.equal(deliveryEvidence([mismatch]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, mismatch, run("retry", 9, true)]).delivery, "reported");
  assert.equal(deliveryEvidence([build, { ...check, state: "output-denied" }]).delivery, "blocked");
});

test("stale text and a successful scoped diff cannot certify a later terminal version", () => {
  const read = (hash?: string, grantRevision = "v1") => ({ toolName: "readProjectFile", state: "output-available",
    output: { path, grantId: name, grantRevision, hash, status: "ok", lines: [{ text: "data" }] } });
  const diff = (scope: string, status: string) => ({ toolName: "readProjectDiff", state: "output-available",
    input: { scope, grantId: name }, output: { status, complete: true } });
  assert.equal(deliveryEvidence([build, read("0".repeat(16))]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, read()]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, read(digest.slice(0, 16), "v2")]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, read(digest.slice(0, 16))]).delivery, "reported");
  const metadataOnly = { ...build, output: { ...build.output,
    fileChanges: { complete: true, files: [{ path, after: { bytes: bytes.length } }] } } };
  assert.equal(deliveryEvidence([metadataOnly, read(digest.slice(0, 16))]).delivery, "unverified");
  assert.equal(deliveryEvidence([build, diff("run", "ok")]).delivery, "unverified");
  const denied = diff("workspace", "not-a-repository");
  assert.equal(deliveryEvidence([denied, diff("run", "ok"), build, check]).delivery, "unverified");
  assert.equal(deliveryEvidence([denied, diff("workspace", "ok"), build, check]).delivery, "reported");
});

test("only the edited artifact loses its verification after a new write, move or deletion", () => {
  const hash = "1".repeat(16);
  const edit = (target: string, deleted = false) => ({
    toolName: deleted ? "organizeProjectFile" : "editProjectFile", state: "output-available",
    output: { grantId: name, path: target, hash, fileChanges: { complete: true, files: [
      { path: target, after: deleted ? null : { bytes: 4 } },
    ] } },
  });
  const read = (sourceHash: string) => ({ toolName: "readProjectFile", state: "output-available",
    output: { path, grantId: name, grantRevision: "v1", kind: "local-file-table", sourceHash, cells: [{ type: "text" }] } });
  const complete = [build, check];
  assert.equal(deliveryEvidence([...complete, edit("other.txt")]).delivery, "reported");
  assert.equal(deliveryEvidence([...complete, edit(path)]).delivery, "unverified");
  assert.equal(deliveryEvidence([...complete, edit(path), read(digest.slice(0, 16))]).delivery, "unverified");
  assert.equal(deliveryEvidence([...complete, edit(path), read(hash)]).delivery, "reported");
  assert.equal(deliveryEvidence([...complete, edit(path, true), read(hash)]).delivery, "unverified");
});

test("moving an inspected workspace file outside the workspace invalidates its original location", () => {
  const move = (cwd: string, workspaceId: string | null) => ({
    toolName: "organizeExternalProjectFile", state: "output-available",
    output: { status: "done", workspaceId: name, fileChanges: { complete: true, files: [
      { path: "data.bin", grantId: "outside", cwd: "D:\\export", workspaceId: null, before: null, after: { bytes: 4 } },
      { path: "data.bin", grantId: "file-id", cwd, workspaceId, before: { bytes: 4 }, after: null },
    ] } },
  });
  const delivered = (cwd: string, workspaceId: string | null) => deliveryEvidence([build, check, move(cwd, workspaceId)]).delivery;
  assert.equal(delivered("D:\\project\\out", name), "unverified");
  assert.equal(delivered("D:\\project\\other", name), "reported");
  assert.equal(delivered("D:\\project\\out", "another"), "reported");
  assert.equal(delivered("D:\\other\\out", null), "reported");
});

test("a late background check cannot replace a newer artifact with an older snapshot", () => {
  const old = run("background", 0, false);
  const started = { ...old, output: { ...old.output, status: "running", fileChanges: undefined, finishedAt: null } };
  const ended = { toolName: "checkTerminalCommand", state: "output-available", input: { id: "background" }, output: {
    ...old.output, fileChanges: { complete: true, files: [{ path, after: { bytes: 4, hash: "1".repeat(16) } }] },
  } };
  const current = run("foreground", 3, false);
  const validated = run("validate", 6, true);
  const staleRead = { toolName: "readProjectFile", state: "output-available", output: {
    path, grantId: name, grantRevision: "v1", hash: "1".repeat(16), status: "ok", lines: [{ text: "old" }],
  } };
  assert.equal(deliveryEvidence([started, current, validated, ended]).delivery, "reported");
  assert.equal(deliveryEvidence([started, current, ended, staleRead]).delivery, "unverified");
  assert.equal(deliveryEvidence([started, current, ended, validated]).delivery, "reported");
  const late = { ...old, output: ended.output };
  assert.equal(deliveryEvidence([current, late, staleRead]).delivery, "unverified");
  assert.equal(deliveryEvidence([current, late, validated]).delivery, "reported");
});

test("a saved background exit before a workspace edit cannot replace the checked edit on a late first check", () => {
  const previous = changes.files[0], hash = "1".repeat(16), cwd = "D:\\project";
  const late = { toolName: "checkTerminalCommand", input: { id: "build" }, state: "output-available",
    output: { ...build.output, historical: true, grantRevision: "v1" } };
  const binding = { grantId: name, cwd, revision: "v1", path };
  const replacement = { path, kind: "modified", before: { bytes: 4 }, after: { bytes: 9, hash } };
  const edit = { toolName: "editProjectFile", state: "output-available", input: { grantId: name, binding },
    output: { grantId: name, path, cwd, startedAt: time(5), hash, beforeHash: previous.after?.hash,
      fileChanges: { complete: true, files: [replacement] } } };
  const read = (value = hash) => ({ toolName: "readProjectFile", state: "output-available", input: { grantId: name, path },
    output: { path, grantId: name, grantRevision: "v1", hash: value, status: "ok", lines: [{ text: "checked" }] } });
  const summarize = (steps: unknown[]) => collectEditedFiles(JSON.parse(JSON.stringify(steps))
    .map((item: { toolName: string }) => ({ ...item, type: "tool-" + item.toolName })));
  const delivered = (...steps: unknown[]) => deliveryEvidence(JSON.parse(JSON.stringify(steps))).delivery;
  const variants = [
    edit,
    { ...edit, toolName: "editProjectFiles", input: { grantId: name, binding: { cwd, files: [binding] } } },
    { ...edit, toolName: "organizeProjectFile", input: { grantId: name, binding: { cwd, revision: "v1" } } },
  ];
  for (const write of variants) {
    assert.equal(delivered(write), "reported");
    assert.equal(delivered(plan([path]), write), "reported");
    assert.equal(delivered(write, read(previous.after!.hash)), "unverified");
    assert.equal(delivered(plan([path]), write, read(previous.after!.hash)), "unverified");
    assert.equal(delivered(plan([path]), write, read(previous.after!.hash), read()), "reported");
    assert.equal(delivered(write, { ...read(), output: { ...read().output, grantRevision: "v2" } }), "unverified");
    assert.equal(delivered(write, late), "unverified");
    assert.equal(delivered(write, read(), late), "reported");
    assert.equal(delivered(write, late, read()), "reported");
    assert.equal(delivered(write, late, read(previous.after!.hash)), "unverified");
    assert.equal(delivered(run("initial", -2, false), write, read(), late), "reported");
    const validated = run("validate-replacement", 6, true);
    assert.equal(delivered(write, { ...validated, output: { ...validated.output,
      fileCheck: { status: "matched", path, hash, bytes: 9 } } }, late), "reported");
    assert.deepEqual(summarize([write, late]), summarize([late, write]));
    assert.deepEqual(summarize([write, late]).files, [{ ...previous, after: replacement.after, grantId: name, cwd, observed: true }]);
  }
  for (const startedAt of [undefined, "invalid", time(2), time(3)]) {
    assert.equal(delivered({ ...edit, output: { ...edit.output, startedAt } }, read(), late), "unverified");
  }
  // A newer command may have put the original bytes back. Matching beforeHash alone cannot establish order.
  const reverted = { ...late, output: { ...late.output, startedAt: time(6), finishedAt: time(7) } };
  assert.equal(delivered(edit, read(), reverted), "unverified");
  assert.equal(delivered(edit, read(), reverted, read(previous.after!.hash)), "reported");
  for (const changed of [{ cwd: "D:\\new" }, { grantRevision: "v2" }, { grantId: "other" }, { finishedAt: "invalid" },
    { startedAt: "invalid" }, { startedAt: time(4) }]) {
    assert.equal(delivered(edit, read(), { ...late, output: { ...late.output, ...changed } }), "unverified");
  }
  const renewed = { ...edit, input: { grantId: name, binding: { ...binding, revision: "v2" } } };
  assert.equal(delivered(build, renewed, read()), "unverified");
  assert.equal(delivered(renewed, read(), late), "unverified");
  const unbound = { ...edit, input: { grantId: name } };
  assert.equal(delivered(unbound, read(), late), "unverified");
  const removed = { ...edit, output: { ...edit.output, fileChanges: { complete: true, files: [
    { ...replacement, kind: "deleted", after: null },
  ] } } };
  assert.equal(delivered(removed, late, read(previous.after!.hash)), "unverified");
  assert.deepEqual(summarize([removed, late]).files, []);
  const moved = { toolName: "organizeExternalProjectFile", state: "output-available",
    input: { binding: { workspaceId: name, workspaceRevision: "v1" } },
    output: { workspaceId: name, startedAt: time(5), fileChanges: { complete: true, files: [
      { ...removed.output.fileChanges.files[0], path: "data.bin", grantId: "single-file", cwd: cwd + "\\out", workspaceId: name },
    ] } } };
  assert.equal(delivered(moved, late, read(previous.after!.hash)), "unverified");
  assert.deepEqual(summarize([moved, late]).files, []);
});

test("workspace edit timing stays local to the receipt and old results are unchanged", () => {
  for (const toolName of ["editProjectFile", "editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"]) {
    const result = { status: "done", fileChanges: changes };
    const local = { ...result, startedAt: time(8) };
    const project = (value: typeof result) => projectTerminalInputs([{ role: "tool", content: [
      { type: "tool-result", toolName, toolCallId: "write", output: { type: "json", value } },
    ] }]);
    assert.deepEqual(project(local), project(result));
    assert.equal(local.startedAt, time(8));
  }
});

test("case-distinct entries in the same snapshot each need verification even with identical contents", () => {
  const other = "out/DATA.bin";
  const after = snapshot();
  after.files.set(other, version);
  const fileChanges = compareFileSnapshots({ files: new Map(), complete: true }, after);
  const producer = { ...build, output: { ...build.output, fileChanges } };
  const next = run("again", 8, true);
  const second = { ...next, input: { ...next.input, verifyFile: other }, output: {
    ...next.output, fileCheck: checkArtifact(other, after, after, ok),
  } };
  assert.equal(deliveryEvidence([producer, check]).delivery, "unverified");
  assert.equal(deliveryEvidence([producer, second]).delivery, "unverified");
  assert.equal(deliveryEvidence([producer, check, second]).delivery, "reported");
});

test("a real validation command must read the same artifact and retain its original workspace", async t => {
  const cleanup = createTestDatabase();
  const { db } = await import("@/db");
  const { createGrant } = await import("@/lib/local-files/grants");
  const { readProjectFileForChat } = await import("@/lib/project-files/service");
  const { bindTerminalApproval, runTerminalCommand } = await import("@/lib/terminal/runtime");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-artifact-")));
  t.after(async () => {
    await db.$disconnect();
    await rm(root, { recursive: true, force: true });
    cleanup();
  });
  const { id: grantId } = await createGrant({ path: root });
  const csv = "item,amount\r\nx,2\r\n";
  await writeFile(join(root, "cost.csv"), csv);
  const read = { grantId, path: "cost.csv", startLine: 1, lineCount: 10 };
  const raw = await readProjectFileForChat(read);
  const cells = await readProjectFileForChat({ ...read, table: { startRow: 1, rowCount: 2, startColumn: 1, columnCount: 2 } });
  const hash = createHash("sha256").update(csv).digest("hex").slice(0, 16);
  assert.ok("hash" in raw && raw.hash === hash);
  assert.ok("sourceHash" in cells && cells.sourceHash === hash);
  assert.equal(cells.grantRevision, raw.grantRevision);
  await writeFile(join(root, "payload.bin"), bytes);
  const command = process.platform === "win32"
    ? "(Get-FileHash -LiteralPath 'payload.bin' -Algorithm SHA256).Hash"
    : "sha256sum payload.bin | cut -d ' ' -f 1";
  const launch = async (text: string) => runTerminalCommand(await bindTerminalApproval({ grantId, command: text, verifyFile: "payload.bin" }));
  const first = await launch(command);
  assert.equal(first.exitCode, 0);
  assert.deepEqual(first.fileCheck, { ...receipt, path: "payload.bin" });
  const alias = await bindTerminalApproval({ grantId, command, verifyFile: ".\\PAYLOAD.bin" });
  const repeated = await runTerminalCommand(alias);
  const resolves = await realpath(join(root, "PAYLOAD.bin")).catch(() => undefined);
  if (process.platform === "win32" && resolves) {
    assert.deepEqual(repeated.fileCheck, first.fileCheck);
    const produced = { ...build, input: { ...build.input, grantId, binding: { ...build.input.binding, grantId, revision: alias.binding.revision } },
      output: { ...build.output, cwd: root, grantId, fileChanges: { ...changes, files: [{ ...changes.files[0], path: "payload.bin" }] } } };
    const verified = { ...check, input: alias, output: repeated };
    assert.equal(deliveryEvidence([produced, verified]).delivery, "reported");
  } else assert.equal(repeated.fileCheck?.status, "unavailable");
  const empty = await launch("echo passed");
  assert.equal(empty.exitCode, 0);
  assert.equal(empty.fileCheck?.status, "digest-mismatch");
});
