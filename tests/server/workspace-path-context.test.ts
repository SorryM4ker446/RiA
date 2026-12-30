import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelMessage } from "ai";
import { captureParentContext, eligibleContext } from "@/lib/agents/parent-context";
import { EMPTY_SUMMARY_STATE, foldIntoState, toolCallsIn } from "@/lib/chat/compaction-state";
import { deliveryEvidence } from "@/lib/chat/finish-reason";
import { createStepContext } from "@/lib/chat/step-context";
import { contextBudget } from "@/lib/models/context-budget";
import { createModelProgress } from "@/tools/model-progress";

const file = "docs/notes.ts";
const aliases = ["./docs/notes.ts", ".\\docs\\notes.ts", "./.\\docs/notes.ts", "./docs//notes.ts/"];
const invalid = ["docs/./notes.ts", "other/../docs/notes.ts", ".//docs/notes.ts", ".\\\\docs\\notes.ts"];

function read(path: string, toolCallId = "read", grantId = "workspace", resultPath = file): ModelMessage[] {
  const call = { toolName: "readProjectFile", toolCallId };
  const receipt = { grantId, path: resultPath, hash: "0123456789abcdef", lines: [{ line: 1, text: "content" }] };
  return [
    { role: "assistant", content: [{ type: "tool-call", ...call, input: { grantId, path } }] },
    { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: receipt } }] },
  ];
}

test("a delegated file observation accepts current-directory prefixes only on a matching request", async () => {
  const project = async (messages: ModelMessage[]) => {
    const snapshot = captureParentContext({ chatId: "chat", runId: null, original: [], updates: [], textOnlySummary: false,
      fitted: { messages, summary: "", requests: [] } });
    const scoped = await eligibleContext(snapshot, { workspace: { id: "workspace" }, directoryScope: { relativePath: "docs" },
      allows: () => true, bindDocuments: async () => new Map() }, { readProjectFile: {} });
    return scoped.records.map(row => JSON.parse(row));
  };
  const expected = await project(read(file));
  assert.equal(expected[0].input.path, "notes.ts");
  for (const path of aliases) assert.deepEqual(await project(read(path)), expected);
  for (const path of [...invalid, "docs/other.ts"]) assert.deepEqual(await project(read(path)), []);
  assert.deepEqual(await project(read(aliases[0], "read", "old")), []);
  assert.deepEqual(await project(read("./private/notes.ts", "read", "workspace", "private/notes.ts")), []);
  assert.deepEqual(await project(read("./docs/notes.ts", "read", "workspace", "./docs/notes.ts")), []);
});

test("a fold avoids restoring a visible workspace file twice without rewriting tool arguments", async () => {
  const first = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [
    { toolName: "readProjectFile", input: { grantId: "workspace", path: aliases[1] }, output: "Version changed" },
  ] });
  const recovered = foldIntoState(first, { toolCalls: toolCallsIn(read(aliases[0])) });
  assert.deepEqual(recovered.files, [{ grantId: "workspace", path: file, hash: "0123456789abcdef" }]);
  const messages: ModelMessage[] = [...aliases.flatMap((path, index) => read(path, String(index))),
    ...read("./docs/other.ts", "old", "old", "docs/other.ts"), ...read("docs/./other.ts", "invalid", "workspace", "docs/other.ts"),
    { role: "assistant", content: [{ type: "tool-call", toolName: "extension", toolCallId: "opaque",
      input: { grantId: "workspace", path: "./docs/other.ts" } }] }];
  const original = structuredClone(messages);
  const step = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }),
    handoff: { state: "Earlier work", calls: [] }, summarize: async () => assert.fail("Already fits"),
    restoreWorkspace: async () => "workspace",
    restoreAfterFold: async inUse => [file, "docs/other.ts"].filter(path => !inUse.has(path)).join(" "),
  });
  const prepared = await step.prepare(messages);
  assert.match(String(prepared.messages[0].content), /docs\/other\.ts/);
  assert.doesNotMatch(String(prepared.messages[0].content), /docs\/notes\.ts/);
  assert.deepEqual(messages, original);
});

test("only completed batch writes in this workspace suppress older references during restoration", async () => {
  const call = { toolName: "editProjectFiles", toolCallId: "batch" };
  const messages: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool-call", ...call, input: { excerpt: "large batch" } }] },
    { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: { grantId: "workspace",
      items: [{ path: file, outcome: "written" }, { path: "other.ts", outcome: "needs-check" }] } } }] },
  ];
  for (const workspace of ["workspace", "different"]) {
    let seen: string[] | undefined;
    const step = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }),
      handoff: { state: "Earlier work", calls: [] }, summarize: async () => assert.fail("Already fits"),
      restoreWorkspace: async () => workspace,
      restoreAfterFold: async inUse => { seen = [...inUse]; return ""; },
    });
    await step.prepare(messages);
    assert.deepEqual(seen, workspace === "workspace" ? [file] : []);
  }
});

test("failed, skipped and pending requests cannot replace a known version or suppress restoration", async () => {
  const earlier = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: toolCallsIn(read(file)) });
  const input = { grantId: "workspace", path: aliases[0] };
  for (const toolName of ["readProjectFile", "editProjectFile"]) {
    const call = { toolName, toolCallId: "retry" };
    const request: ModelMessage = { role: "assistant", content: [{ type: "tool-call", ...call, input }] };
    const failed: ModelMessage = { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "error-text", value: "Version changed" } }] };
    const skipped: ModelMessage = { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: { skipped: true } } }] };
    for (const messages of [[request, failed], [request, skipped], [request]]) {
      const state = foldIntoState(earlier, { toolCalls: toolCallsIn(messages) });
      assert.deepEqual(state.files, earlier.files);
      const step = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }),
        handoff: { state: "Earlier work", calls: [] }, summarize: async () => assert.fail("Already fits"),
        restoreWorkspace: async () => "workspace",
        restoreAfterFold: async inUse => inUse.has(file) ? "" : "Freshly restored",
      });
      assert.match(String((await step.prepare(messages)).messages[0].content), /Freshly restored/);
    }
    for (const state of ["output-error", "output-denied", "approval-requested"]) {
      const folded = foldIntoState(earlier, { toolCalls: [{ ...call, input, state }] });
      assert.deepEqual(folded.files, earlier.files);
    }
  }
});

test("a successful retry resolves equivalent workspace paths and preserves all other conditions", () => {
  function retried(toolName: string, first: object, next: object) {
    const initial = structuredClone(first);
    const result = deliveryEvidence([
      { toolName, input: first, state: "output-error" },
      { toolName, input: next, state: "output-available", output: { status: "ok" } },
    ]);
    assert.deepEqual(first, initial);
    return result.delivery;
  }
  const input = { grantId: "workspace", path: file, expectedHash: "0123456789abcdef" };
  for (const tool of ["readProjectFile", "editProjectFile", "readProjectDiff", "navigateProjectCode"]) {
    for (const path of aliases) assert.equal(retried(tool, { ...input, path }, input), "reported");
    for (const path of invalid) assert.equal(retried(tool, { ...input, path }, input), "unverified");
    assert.equal(retried(tool, input, { ...input, path: aliases[0], expectedHash: "abcdef0123456789" }), "unverified");
    assert.equal(retried(tool, input, { ...input, path: aliases[0], grantId: "other" }), "unverified");
  }
  for (const tool of ["listProjectDirectory", "searchProjectFiles"]) {
    assert.equal(retried(tool, { directory: ".\\docs" }, { directory: "docs" }), "reported");
  }
  const batch = (path: string) => ({ changes: [{ path, content: "./docs" }, { path: "other", content: "text" }] });
  assert.equal(retried("editProjectFiles", batch(aliases[1]), batch(file)), "reported");
  const edit = (path: string, revision: string) => ({ ...input, path, content: "./docs", binding: { path: file, revision } });
  assert.equal(retried("editProjectFile", edit(aliases[0], "v1"), edit(file, "v1")), "reported");
  assert.equal(retried("editProjectFile", edit(aliases[0], "v1"), edit(file, "v2")), "unverified");
  assert.equal(retried("editProjectFile", edit(aliases[0], "v1"), { ...edit(file, "v1"), content: "docs" }), "unverified");
  const move = (path: string, destination: string) => ({ operation: "move", path, destination,
    additional: [{ operation: "delete", path: destination + ".old" }] });
  assert.equal(retried("organizeProjectFile", move(aliases[1], "./next"), move(file, "next")), "reported");
  assert.equal(retried("organizeProjectFile", move(aliases[1], "./next"), move(file, "other")), "unverified");
  for (const tool of ["readExternalProjectFile", "extension"]) {
    assert.equal(retried(tool, input, { ...input, path: aliases[0] }), "unverified");
  }
});

test("identical file observations through aliases count as repeats until the version or range changes", () => {
  function repeats(last: object) {
    const progress = createModelProgress();
    for (const [index, path] of [file, ...aliases].entries()) {
      const toolCallId = String(index);
      const input = { grantId: "workspace", path, startLine: 1, expectedHash: "0123456789abcdef", ...(index === 3 ? last : {}) };
      progress.beforeStep({
        toolCalls: [{ toolName: "readProjectFile", toolCallId, input }],
        toolResults: [{ toolCallId, output: { path: file, hash: "0123456789abcdef", lines: [{ line: 1, text: "example" }] } }],
      });
    }
    return progress.finalAnswerOnly;
  }
  assert.equal(repeats({}), true);
  assert.equal(repeats({ expectedHash: "abcdef0123456789" }), false);
  assert.equal(repeats({ startLine: 4 }), false);
});
