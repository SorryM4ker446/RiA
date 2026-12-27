import assert from "node:assert/strict";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ProjectChangeResult } from "@/lib/project-files/changes";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { startRun } = await import("@/lib/agent/runs");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { prepareExternalRead, prepareExternalEdit } = await import("@/lib/project-files/external");
const { prepareExternalOrganizeApproval } = await import("@/lib/project-files/external-organize");
const { bindOrganize } = await import("@/lib/project-files/organize");
const { bindProjectEdit, readProjectFile } = await import("@/lib/project-files/service");
const { bindBatchEdit } = await import("@/lib/project-files/batch-edit");
const { createChatToolSet, executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");

after(async () => { await db.$disconnect(); cleanup(); });

async function fixture(t: TestContext, workspace = false, maxSteps = 1) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ria-file-admission-")));
  const grant = workspace ? await createGrant({ path: root }) : undefined;
  t.after(async () => {
    if (grant) await revokeGrant(grant.id);
    if (path.dirname(root) !== await fs.realpath(tmpdir()) || !path.basename(root).startsWith("ria-file-admission-")) throw Error("Unexpected test directory");
    await fs.rm(root, { recursive: true, force: true });
  });
  const { id: chatId } = await db.chat.create({ data: { title: "File notes", workspaceGrantId: grant?.id, approvalRule: "full" } });
  const { id: runId } = await startRun({ chatId, goal: "File notes", budget: { maxSteps, maxCostUsd: 1 } });
  const file = path.join(root, "notes.txt"), destination = path.join(root, "archive.txt");
  await fs.writeFile(file, "draft");
  const options = { chatId, runId, trigger: "auto", automaticApproval: "allow", toolCallId: "change" } as const;
  const revoke = () => db.chat.update({ where: { id: chatId }, data: { approvalRule: "ask" } });
  const receipt = () => db.agentStep.findFirstOrThrow({ where: { runId, toolCallId: "change" } });
  const checkpoints = () => db.fileCheckpoint.findMany({ where: { runId }, select: { kind: true } });
  return { file, destination, root, grant, options, revoke, receipt, checkpoints };
}

test("preparing a folder tool cannot substitute another workspace for the approved one", async t => {
  const { grant, options } = await fixture(t, true);
  const descriptor = getToolDescriptor("readProjectFile")!;
  let executed = false;
  await assert.rejects(executeRegisteredTool({
    ...descriptor,
    prepareInput: async ({ input }) => ({ ...input, grantId: "another-grant" }),
    execute: async () => { executed = true; return {}; },
  }, { grantId: grant!.id, path: "notes.txt" }, { ...options, automaticApproval: undefined }), { code: "FORBIDDEN" });
  assert.equal(executed, false);
});

// Observe the point where the original moves aside. With permission already
// withdrawn, even a temporary claim followed by restoration is too late.
async function checkClaim<T>(file: string, onClaim: (() => PromiseLike<unknown>) | null, run: () => Promise<T>) {
  const rename = fs.rename;
  let claims = 0;
  try {
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (from === file) { claims++; await onClaim?.(); }
    };
    syncBuiltinESMExports();
    const result = await run();
    assert.equal(claims, onClaim ? 1 : 0);
    return result;
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
}

// Pause the stream used to recheck the claimed original. A later rollback
// would still have briefly exposed the replacement to other applications.
async function duringOriginalCheck<T>(file: string, change: () => PromiseLike<unknown>, run: () => Promise<T>) {
  const { createReadStream } = nodeFs;
  const { link } = fs;
  let changed = false, published = false;
  try {
    nodeFs.createReadStream = (...args) => {
      const stream = createReadStream(...args);
      const name = String(args[0]);
      if (!changed && path.dirname(name) === path.dirname(file) && name.endsWith(".aside")) {
        const read = stream[Symbol.asyncIterator].bind(stream);
        stream[Symbol.asyncIterator] = async function* () {
          const done = yield* read();
          await change();
          changed = true;
          return done;
        };
      }
      return stream;
    };
    fs.link = async (source, target) => {
      if (target === file && !String(source).endsWith(".aside")) published = true;
      return link(source, target);
    };
    syncBuiltinESMExports();
    const result = await run();
    assert.ok(changed);
    assert.equal(published, false);
    return result;
  } finally {
    nodeFs.createReadStream = createReadStream;
    fs.link = link;
    syncBuiltinESMExports();
  }
}

for (const batch of [false, true]) for (const phase of ["claim", "publish"] as const) {
  test(`a workspace ${batch ? "batch" : "single"} edit rechecks permission after reading instructions before ${phase}`, async t => {
    const f = await fixture(t, true);
    const grantId = f.grant!.id;
    const folder = path.join(f.root, "work"), file = path.join(folder, "notes.txt"), instructions = path.join(folder, "AGENTS.md");
    await fs.mkdir(folder);
    await fs.rename(f.file, file);
    await fs.writeFile(instructions, "Keep a copy of the notes.");
    const target = "work/notes.txt";
    const read = await readProjectFile({ grantId, path: target, startLine: 1, lineCount: 1 });
    const edit = { path: target, expectedHash: read.hash, instructionsVersion: read.instructions!.instructionsVersion, content: "final" };
    const input = batch ? await bindBatchEdit({ grantId, changes: [{ path: "archive.txt", content: "copy" }, edit] })
      : await bindProjectEdit({ grantId, ...edit });
    const tool = getToolDescriptor(batch ? "editProjectFiles" : "editProjectFile")!;
    let staged = false, claimed = false, revoked = false;
    const { writeFile, open } = fs;
    try {
      // Both hooks read the same scoped instructions. Revoke during the
      // selected read, after staging or after the original has moved aside.
      fs.writeFile = async (...args) => {
        await writeFile(...args);
        if (typeof args[0] === "string" && args[0].startsWith(folder + path.sep)) staged = true;
      };
      fs.open = async (...args) => {
        if (args[0] === instructions && staged && !revoked && claimed === (phase === "publish")) {
          await f.revoke();
          revoked = true;
        }
        return open(...args);
      };
      syncBuiltinESMExports();
      const { output } = await checkClaim(file, phase === "claim" ? null : async () => { claimed = true; },
        () => executeRegisteredTool(tool, input, f.options));
      assert.ok(revoked);
      assert.equal(await fs.readFile(file, "utf8"), "draft");
      assert.deepEqual((await fs.readdir(folder)).sort(), ["AGENTS.md", "notes.txt"]);
      const receipt = await f.receipt();
      if (batch) {
        assert.equal(output.status, "partial");
        assert.deepEqual(output.items.map((item: { outcome: string }) => item.outcome), ["written", "needs-check"]);
        assert.equal(await fs.readFile(f.destination, "utf8"), "copy");
        assert.equal(receipt.state, "failed");
        assert.deepEqual(receipt.output, output);
        assert.deepEqual(await f.checkpoints(), [{ kind: "created" }]);
      } else {
        assert.equal(output.skipped, "approval-rule-changed");
        assert.equal(receipt.state, "skipped");
        assert.deepEqual(await f.checkpoints(), []);
      }
    } finally {
      fs.writeFile = writeFile;
      fs.open = open;
      syncBuiltinESMExports();
    }
  });
}

async function externalEdit(f: Awaited<ReturnType<typeof fixture>>) {
  const { chatId } = f.options;
  const read = await executeRegisteredTool(getToolDescriptor("readExternalProjectFile")!,
    await prepareExternalRead({ path: f.file, reason: "Review notes" }, chatId), { ...f.options, toolCallId: "read" });
  return prepareExternalEdit({ path: f.file, reason: "Publish notes", readRunId: read.output.readRunId,
    readCallId: read.output.readCallId, expectedHash: read.output.hash, edits: [{ oldText: "draft", newText: "final" }] }, chatId);
}

for (const toolId of ["editProjectFile", "editProjectFiles", "editExternalProjectFile", "organizeProjectFile"] as const) {
  test(`${toolId} cannot publish when permission changes while rereading the original`, async t => {
    const external = toolId === "editExternalProjectFile", batch = toolId === "editProjectFiles";
    const f = await fixture(t, !external, external ? 2 : 1);
    const input = await (async () => {
      if (external) return externalEdit(f);
      const grantId = f.grant!.id;
      if (toolId === "organizeProjectFile") {
        await fs.writeFile(f.destination, "final");
        return bindOrganize({ grantId, operation: "copy", path: "archive.txt", destination: "notes.txt", overwrite: true });
      }
      const read = await readProjectFile({ grantId, path: "notes.txt", startLine: 1, lineCount: 1 });
      const edit = { path: "notes.txt", expectedHash: read.hash, content: "final" };
      return batch ? bindBatchEdit({ grantId, changes: [{ path: "archive.txt", content: "copy" }, edit] })
        : bindProjectEdit({ grantId, ...edit });
    })();
    const revoke = external ? () => db.agentRun.update({ where: { id: f.options.runId }, data: { spentCostUsd: 1 } }) : f.revoke;
    const { output } = await duringOriginalCheck(f.file, revoke,
      () => executeRegisteredTool(getToolDescriptor(toolId)!, input, f.options));
    assert.equal(await fs.readFile(f.file, "utf8"), "draft");
    assert.deepEqual((await fs.readdir(f.root)).sort(), batch || toolId === "organizeProjectFile" ? ["archive.txt", "notes.txt"] : ["notes.txt"]);
    const receipt = await f.receipt();
    if (batch || toolId === "organizeProjectFile") {
      assert.equal(output.status, "partial");
      assert.deepEqual(output.items.map((item: { outcome: string }) => item.outcome), batch ? ["written", "needs-check"] : ["needs-check"]);
      assert.equal(receipt.state, "failed");
      assert.deepEqual(receipt.output, output);
    } else {
      assert.equal(output.skipped, external ? "budget" : "approval-rule-changed");
      assert.equal(receipt.state, "skipped");
      if (external) assert.equal(receipt.errorCode, "cost-budget");
    }
    assert.deepEqual(await f.checkpoints(), batch ? [{ kind: "created" }] : []);
  });
}

for (const automatic of [true, false]) {
  test(`external replacement rechecks ${automatic ? "automatic permission" : "the existing user decision"} after claiming the file`, async t => {
    const f = await fixture(t, false, 2);
    const { chatId } = f.options;
    const input = await externalEdit(f);
    const call = { toolCallId: "change", messages: [] };
    const claimedCalls = new Map<string, string>();
    if (!automatic) claimedCalls.set(call.toolCallId, "editExternalProjectFile");
    const { editExternalProjectFile: edit } = await createChatToolSet({ chatId, runId: f.options.runId, claimedCalls });
    assert.ok(typeof edit.needsApproval === "function");
    assert.equal(await edit.needsApproval(input, call), !automatic);
    assert.equal(claimedCalls.size, 0);
    const output = await checkClaim(f.file, f.revoke, async () => await edit.execute!(input, call)) as { skipped?: string };
    assert.equal(await fs.readFile(f.file, "utf8"), automatic ? "draft" : "final");
    assert.deepEqual(await fs.readdir(f.root), ["notes.txt"]);
    assert.equal(output.skipped, automatic ? "approval-rule-changed" : undefined);
    assert.equal((await f.receipt()).state, automatic ? "skipped" : "done");
    assert.deepEqual(await f.checkpoints(), automatic ? [] : [{ kind: "modified" }]);
  });
}

for (const operation of ["mkdir", "delete"] as const) for (const replace of [false, true]) {
  test(`workspace ${operation} rechecks ${replace ? "directory identity after authorization" : "permission after reading the directory's instructions"}`, async t => {
    const f = await fixture(t, true);
    const grantId = f.grant!.id;
    const folder = path.join(f.root, "work"), instructions = path.join(folder, "AGENTS.md");
    await fs.mkdir(folder);
    await fs.rename(f.file, path.join(folder, "notes.txt"));
    await fs.writeFile(instructions, "Keep a copy of the notes.");
    const removing = operation === "delete";
    if (removing) await fs.mkdir(path.join(folder, "archive"));
    const read = await readProjectFile({ grantId, path: "work/notes.txt", startLine: 1, lineCount: 1 });
    const input = await bindOrganize({ grantId, operation, path: "work/archive", recursive: removing,
      instructionsVersion: read.instructions!.instructionsVersion });
    const tool = getToolDescriptor("organizeProjectFile")!;
    let applying = false, checked = false, changed = false;
    const { open } = fs;
    try {
      fs.open = async (...args) => {
        if (args[0] === instructions && applying && !checked) {
          checked = true;
          if (!replace) { await f.revoke(); changed = true; }
        }
        return open(...args);
      };
      syncBuiltinESMExports();
      const { output } = await executeRegisteredTool({ ...tool, execute(context) {
        return tool.execute({ ...context,
          recordProgress: async progress => { await context.recordProgress!(progress); applying = true; },
          verifyWorkspaceTarget: async () => {
            await context.verifyWorkspaceTarget!();
            if (replace && checked && !changed) {
              const dir = removing ? path.join(folder, "archive") : folder;
              await fs.rename(dir, dir + "-old");
              await fs.mkdir(dir);
              changed = true;
            }
          },
        });
      } }, input, f.options);
      assert.ok(changed);
      assert.equal((await fs.readdir(folder)).includes("archive"), removing);
      assert.equal(output.status, "partial");
      assert.deepEqual((await f.receipt()).output, output);
    } finally {
      fs.open = open;
      syncBuiltinESMExports();
    }
  });
}

test("a staged external creation cannot publish after its run spends the remaining budget", async t => {
  const f = await fixture(t);
  const input = await prepareExternalOrganizeApproval({
    operation: "create", path: f.destination, content: "new", reason: "File notes",
  }, f.options.chatId);
  const write = fs.writeFile;
  let staged = false;
  try {
    fs.writeFile = async (file, data, options) => {
      await write(file, data, options);
      if (typeof file === "string" && path.dirname(file) === f.root) {
        staged = true;
        await db.agentRun.update({ where: { id: f.options.runId }, data: { spentCostUsd: 1 } });
      }
    };
    syncBuiltinESMExports();
    const { output } = await executeRegisteredTool(getToolDescriptor("organizeExternalProjectFile")!, input, f.options);
    assert.ok(staged);
    assert.deepEqual(await fs.readdir(f.root), ["notes.txt"]);
    assert.equal(output.status, "partial");
    assert.deepEqual(output.fileChanges.files, []);
    assert.deepEqual(await f.checkpoints(), []);
  } finally {
    fs.writeFile = write;
    syncBuiltinESMExports();
  }
});

test("an external deletion restores a claimed original if automatic permission is revoked", async t => {
  const f = await fixture(t);
  const input = await prepareExternalOrganizeApproval({ operation: "delete", path: f.file, reason: "Remove notes" }, f.options.chatId);
  const { output } = await checkClaim(f.file, f.revoke, () =>
    executeRegisteredTool(getToolDescriptor("organizeExternalProjectFile")!, input, f.options));
  assert.equal(output.status, "partial");
  assert.equal(await fs.readFile(f.file, "utf8"), "draft");
  assert.deepEqual(await fs.readdir(f.root), ["notes.txt"]);
  assert.deepEqual(await f.checkpoints(), []);
});

async function prepareMove(f: Awaited<ReturnType<typeof fixture>>) {
  return f.grant ? bindOrganize({ grantId: f.grant.id, operation: "move", path: "notes.txt", destination: "archive.txt" })
    : prepareExternalOrganizeApproval({ operation: "move", path: f.file, destination: f.destination, reason: "File notes" }, f.options.chatId);
}

for (const workspace of [true, false]) {
  test(`a ${workspace ? "workspace" : "local"} move keeps its copy and its receipt when permission changes before source removal`, async t => {
    const f = await fixture(t, workspace);
    const input = await prepareMove(f);
    const tool = getToolDescriptor(workspace ? "organizeProjectFile" : "organizeExternalProjectFile")!;
    let copied = false;
    const { output } = await checkClaim(f.file, null, () => executeRegisteredTool({ ...tool, execute(context) {
      return tool.execute({ ...context, recordProgress: async progress => {
        await context.recordProgress!(progress);
        if (!copied && (progress as ProjectChangeResult).items[0].outcome === "written") {
          copied = true;
          await f.revoke();
        }
      } });
    } }, input, f.options));
    assert.ok(copied);
    assert.equal(output.status, "partial");
    assert.equal(await fs.readFile(f.file, "utf8"), "draft");
    assert.equal(await fs.readFile(f.destination, "utf8"), "draft");
    assert.deepEqual((await fs.readdir(f.root)).sort(), ["archive.txt", "notes.txt"]);
    assert.deepEqual(output.items.map((item: { outcome: string }) => item.outcome), ["written", "needs-check"]);
    const receipt = await f.receipt();
    assert.equal(receipt.state, "failed");
    assert.deepEqual(receipt.output, output);
    assert.deepEqual(await f.checkpoints(), [{ kind: "created" }]);
  });

  test(`a ${workspace ? "workspace" : "local"} move restores the source when the copy changes during final authorization`, async t => {
    const f = await fixture(t, workspace);
    const input = await prepareMove(f);
    const tool = getToolDescriptor(workspace ? "organizeProjectFile" : "organizeExternalProjectFile")!;
    const authorize = workspace ? "verifyWorkspaceTarget" : "beforeSubmit";
    const { open } = fs;
    let claimed = false, verifiedCopy = false, changed = false;
    try {
      fs.open = async (...args) => {
        if (claimed && args[0] === f.destination) verifiedCopy = true;
        return open(...args);
      };
      syncBuiltinESMExports();
      const { output } = await checkClaim(f.file, async () => { claimed = true; }, () =>
        executeRegisteredTool({ ...tool, execute(context) {
          return tool.execute({ ...context, [authorize]: async () => {
            await context[authorize]!();
            if (verifiedCopy && !changed) {
              await fs.writeFile(f.destination, "a later save");
              changed = true;
            }
          } });
        } }, input, f.options));
      assert.ok(changed);
      assert.equal(output.status, "partial");
      assert.equal(await fs.readFile(f.file, "utf8"), "draft");
      assert.equal(await fs.readFile(f.destination, "utf8"), "a later save");
      assert.deepEqual((await fs.readdir(f.root)).sort(), ["archive.txt", "notes.txt"]);
      assert.deepEqual(output.items.map((item: { outcome: string }) => item.outcome), ["written", "needs-check"]);
      assert.deepEqual((await f.receipt()).output, output);
      assert.deepEqual(await f.checkpoints(), [{ kind: "created" }]);
    } finally {
      fs.open = open;
      syncBuiltinESMExports();
    }
  });
}
