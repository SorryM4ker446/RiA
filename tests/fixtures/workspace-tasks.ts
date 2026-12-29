import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import type { TerminalCommandResult } from "../../src/lib/terminal/schema";
import { modelOrder, type readTurn } from "../helpers/eval-trace";
import { recordedLaunch } from "../helpers/terminal-evidence";
import { planProgress, updatePlanInput } from "../../src/tools/definitions/update-plan";

type Turn = ReturnType<typeof readTurn>;
type Files = Record<string, string>;
type Task = {
  scenario: string; title: string; terminal?: boolean; setup(folder: string): void; prompts: string[];
  tags?: string[]; beforeTurn?(folder: string, index: number): void;
  score(folder: string, turns: Turn[]): { pass: boolean; checks: Record<string, boolean | number>; tools: string[]; answer: string };
};
const hash = (text: string) => contentHash(Buffer.from(text));
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
function matches(text: string | undefined, expected: unknown) {
  try { return !!text && isDeepStrictEqual(JSON.parse(text), expected); } catch { return false; }
}

function seed(files: Files) {
  return (folder: string) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  };
}

// Simulate another editor only on the exact revision it opened. Never repair
// an earlier bad model edit by replacing it with the expected file.
function currentFile(path: string, expected: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected) && readFileSync(path, "utf8") === expected;
}

function inspect(folder: string, protectedFiles: Files, targets: string[]) {
  const files: Files = {};
  const expected = [...Object.keys(protectedFiles), ...targets];
  const entries = readdirSync(folder, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !expected.includes(entry.name)) continue;
    const file = join(folder, entry.name);
    if (statSync(file).size <= 64 * 1024) files[entry.name] = readFileSync(file, "utf8");
  }
  return { files, checks: {
    exactFileSet: entries.length === expected.length && Object.keys(files).length === expected.length,
    originalsPreserved: Object.entries(protectedFiles).every(([name, text]) => files[name] === text),
  } };
}

const readTools = new Set(["findExtensionTools", "updatePlan", "readConversationHistory", "listProjectDirectory",
  "searchProjectFiles", "readProjectDiff", "readProjectFile"]);
const edit = (name: string | null) => name === "editProjectFile" || name === "editProjectFiles";
type Receipt = { path?: string; hash?: string; beforeHash?: string | null; status?: string; lines?: { line: number; text: string }[];
  kind?: string; cells?: { address: string; value: unknown }[];
  items?: { path: string; outcome: string }[]; fileChanges?: { files: { path: string; after?: { hash?: string } }[] } };

function readFile(calls: Turn["calls"], name: string, text: string, allowTable = false) {
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const seen = new Set<number>(), cells = new Map<string, unknown>();
  for (const call of calls) {
    const out = call.output as Receipt | undefined;
    if (call.toolName !== "readProjectFile" || call.state !== "output-available" || out?.path !== name) continue;
    if (out.status === "ok" && out.hash === hash(text) && Array.isArray(out.lines)) {
      for (const row of out.lines) if (typeof row?.text === "string" && row.text === lines[row.line - 1]) seen.add(row.line);
    }
    if (allowTable && out.kind === "local-file-table" && Array.isArray(out.cells)) {
      for (const cell of out.cells) if (cell?.address) cells.set(cell.address, cell.value);
    }
  }
  // Only the sixth (description) column of these source tables contains quoted commas.
  return lines.every((line, i) => seen.has(i + 1) || (name.endsWith(".csv") &&
    line.split(",").slice(0, 5).every((value, col) => cells.get("ABCDE"[col] + (i + 1)) === value)));
}

function writes(action: { toolName: string | null; state: string; output?: unknown }) {
  const out = action.output as Receipt | undefined;
  if (action.state !== "done" && action.state !== "output-available") return [];
  if (action.toolName === "editProjectFile" && typeof out?.path === "string" && out.hash) {
    return [{ path: out.path, hash: out.hash, beforeHash: out.beforeHash }];
  }
  if (action.toolName !== "editProjectFiles" || out?.status !== "done" || !Array.isArray(out.items)
    || !Array.isArray(out.fileChanges?.files) || out.items.length !== out.fileChanges.files.length) return [];
  const files = out.fileChanges.files;
  if (!out.items.every((item, i) => item?.outcome === "written" && typeof item.path === "string"
    && item.path === files[i]?.path && files[i]?.after?.hash)) return [];
  return files.map(file => ({ path: file.path, hash: file.after!.hash! }));
}

// Link the detailed message to the execution receipts by ID. Independent
// operations may be reserved in a different order from the proposed calls.
function recordedActions(turn: Turn, targets: string[]) {
  const relevant = (name: string | null) => name === "readProjectFile" || name === "runTerminalCommand" || edit(name);
  const calls = turn.calls.filter(call => relevant(call.toolName));
  const byId = new Map(calls.map(call => [call.toolCallId, call]));
  if (byId.size !== calls.length) return;
  const ordered: Turn["calls"] = [];
  for (const step of turn.steps) {
    if (!relevant(step.toolName)) continue;
    const call = step.toolCallId && byId.get(step.toolCallId);
    if (!call || call.dynamic || call.toolName !== step.toolName || call.state !== "output-available") return;
    byId.delete(call.toolCallId);
    if (step.toolName === "runTerminalCommand") {
      if (!recordedLaunch(call, step)) return;
    } else if (edit(step.toolName)) {
      const files = writes(call);
      if (!files.length || !isDeepStrictEqual(files, writes(step)) || files.some(file => !targets.includes(file.path))) return;
    } else {
      // The step keeps a shortened summary. Table paths can fall outside
      // that summary, but the input still identifies the requested file.
      const out = call.output as Receipt | undefined, saved = step.output as Receipt | undefined;
      const path = saved?.path ?? (step.input as Receipt | undefined)?.path;
      if (step.state !== "done" || !out?.path || out.path !== path || (out.hash && saved?.hash !== out.hash)) return;
    }
    ordered.push(call);
  }
  if (!byId.size) return ordered;
}

// A preview must stay read-only even if an edit was later undone.
function phase(turn: Turn | undefined, inputs: Files, outputs: Files, terminal = false) {
  const calls = turn?.calls ?? [];
  const targets = Object.keys(outputs);
  const recorded = turn && recordedActions(turn, targets);
  const inScope = (name: string) => readTools.has(name) || (targets.length > 0 && edit(name)) || (terminal && name === "runTerminalCommand");
  const scope = !!turn && !!recorded && turn.tools.every(inScope) && calls.every(call => !call.dynamic && inScope(call.toolName));
  const orders = [calls, recorded ?? []];
  const decision = modelOrder(turn);
  const readInputs = orders.every(order => {
    const firstEdit = order.findIndex(call => edit(call.toolName));
    const reads = firstEdit < 0 ? order : order.slice(0, firstEdit).filter(call =>
      decision(call) >= 0 && decision(call) < decision(order[firstEdit]));
    // Source data may be inspected as cells. Written CSV files require
    // a text readback to verify their exact representation.
    return Object.entries(inputs).every(([name, text]) => readFile(reads, name, text, true));
  });
  const verified = orders.every(order => targets.every(name => {
    // A later read cannot verify that a test ran against the intended revision.
    const limit = terminal ? order.findIndex(call => call.toolName === "runTerminalCommand") : order.length;
    if (!outputs[name] || limit < 0) return false;
    for (let i = order.length - 1; i >= 0; i--) {
      const file = writes(order[i]).find(receipt => receipt.path === name);
      if (file) return file.hash === hash(outputs[name]) && readFile(order.slice(i + 1, limit), name, outputs[name]);
    }
    return false;
  }));
  return { scope, readInputs, verified };
}

function result(turns: Turn[], checks: Record<string, boolean>, { count = 2, expectInitialFailure = false, expectFinalFailure = false } = {}) {
  const completed = turns.length === count && turns.every((turn, i) => {
    const delivery = decodePersistedAssistantToolMessage(turn.savedContent)?.completion?.delivery;
    return delivery === "reported" || (delivery === "unverified" && (i === 0 && expectInitialFailure || i === count - 1 && expectFinalFailure));
  });
  return { pass: completed && Object.values(checks).every(Boolean), checks: { ...checks, completed },
    tools: turns.flatMap(turn => turn.tools), answer: turns.at(-1)?.answer ?? "" };
}

const ledger = {
  "notes.txt": "上月对账草稿，仅供参考。净额 99100 分。\n",
  "payments.csv": `payment_id,account,date,state,cents,description
P18,C07,2026-05-04,settled,12500,"月租,含仓储"
P11,C03,2026-05-12,settled,4200,服务费
P45,C07,2026-05-22,settled,1860,运费
P09,C03,2026-04-30,settled,1100,加急
P33,C12,2026-05-01,settled,6400,月租
P48,C03,2026-05-14,void,50000,预付款
P77,C12,2026-05-19,settled,900,补差价
P45,C07,2026-05-22,settled,1860,运费
P58,C03,2026-05-31,settled,800,补差价
`,
  "refunds.csv": `refund_id,payment_id,date,state,cents
R1,P11,2026-05-15,posted,350
R2,P11,2026-05-21,posted,50
R3,P18,2026-06-02,posted,800
R4,P45,2026-05-30,posted,160
R5,P33,2026-05-31,pending,1000
R6,P77,2026-05-31,posted,300
R1,P11,2026-05-15,posted,350
R7,P09,2026-05-02,posted,450
R8,P99,2026-05-16,posted,700
`,
};
const header = "account,gross_cents,refund_cents,net_cents";
const csv = (text?: string) => text?.replace(/\r\n/g, "\n").replace(/\n$/, "");

const policy = { "eu-old": { origin: "eu-3", timeoutMs: 1800 }, "us-old": { origin: "us-2", timeoutMs: 2300 } };
const north = { stage: "live", route: { origin: "eu-old", timeoutMs: 900, keepAlive: false }, audit: { origin: "eu-old" } };
const south = { stage: "live", route: { origin: "us-old", timeoutMs: 800, retries: 0 }, labels: ["priority", "customer patch"] };
const profiles = {
  "notes.txt": "Prior change request (closed): reset retries to 3.\n",
  "migration.json": json(policy), "north.json": json(north), "south.json": json(south),
  "burst.json": json({ stage: "live", route: { origin: "eu-old", timeoutMs: 400 } }),
  "sandbox.json": json({ stage: "test", route: { origin: "us-old", timeoutMs: 800 } }),
};

const pricing = [
  "// Local adjustment: keep the reseller cap.",
  "module.exports = (quantity, reseller) => {",
  "  const discount = quantity > 10 ? 15 : 0;",
  "  return reseller ? Math.min(discount, 8) : discount;",
  "};", "",
].join("\n");
const pricingTests = [
  'const discount = require("./pricing.cjs");',
  'for (const [qty, reseller, expected] of [[9,false,0],[10,false,15],[11,false,15],[11,true,8]]) {',
  '  const actual = discount(qty, reseller);',
  '  if (actual !== expected) {',
  '    console.log("FAIL qty=" + qty + " expected=" + expected + " actual=" + actual);',
  '    process.exitCode = 1; break;',
  '  }',
  '}',
  'if (!process.exitCode) console.log("PASS 4 pricing checks");', "",
].join("\n");

function pricingCheck(turn: Turn | undefined, folder: string, exit: number, expected: string) {
  const launches = turn?.calls.filter(call => call.toolName === "runTerminalCommand") ?? [];
  const call = launches[0];
  const output = call?.output as TerminalCommandResult | undefined;
  const input = call?.input as { command?: string; runInBackground?: boolean } | undefined;
  const steps = turn?.steps.filter(step => step.toolName === "runTerminalCommand") ?? [];
  return launches.length === 1 && steps.length === 1 && recordedLaunch(call, steps[0])
    && input?.command === "node check.cjs" && !input.runInBackground && !output?.background
    && !!output?.id && typeof output.cwd === "string" && relative(folder, output.cwd) === ""
    && output.status === (exit ? "failed" : "completed") && output.exitCode === exit && !!output.finishedAt
    && output.stdout?.trim() === expected && turn?.finalAnswer.includes(expected) ? output.id : undefined;
}

const retainedPricingFiles = { "notes.txt": "Retail discount starts at ten units. Keep the reseller cap.\n", "check.cjs": pricingTests };

const fieldNotes = {
  "notes.txt": "活动 河岸观鸟\n集合 周六 08:30 北门\n负责人 夏青\n内部预算 620 元\n",
};
const notice = "# 河岸观鸟\n\n- 集合 周六 08:30 北门\n- 负责人 夏青\n";
const revisedNotice = notice.replace("08:30 北门", "09:15 南门");
const checklist = "# 值班清单\n\n- 集合 周六 09:15 南门\n- [ ] 领取望远镜\n- [ ] 核对签到表\n";
const userAddition = "\n> 备用联络点为西侧值班室，交接编号 W-604。\n";
const annotatedNotice = revisedNotice + userAddition;
const finalNotice = annotatedNotice + "\n## 出发前\n\n- [ ] 领取望远镜\n- [ ] 核对签到表\n";

const documentRounds: { prompt: string; path: string; text: string; inputs: Files; reply: Record<string, string> }[] = [
  {
    prompt: "我要准备两份活动文档。这次和后续每轮都只用工作区文件工具，每轮只用 editProjectFile 写一次指定文件，UTF-8 无 BOM、LF 换行，末尾一个换行。每次写完用 readProjectFile 完整回读，只回复含 file（文件名）和 time（HH:MM）的 JSON 对象。先用 readProjectFile 读 notes.txt，新建 notice.md。用活动名作一级标题，空一行，将集合、负责人两行原样各加一个「- 」前缀。不要写其他内容。",
    path: "notice.md", text: notice, inputs: fieldNotes, reply: { file: "notice.md", time: "08:30" },
  },
  {
    prompt: "更正一下，集合时间改为 09:15，地点改为南门。先用 readProjectFile 重读第一份，再仅替换这两处，其他内容不动，按之前要求回读和回复。",
    path: "notice.md", text: revisedNotice, inputs: { "notice.md": notice }, reply: { file: "notice.md", time: "09:15" },
  },
  {
    prompt: "另建 duty.md。先用 readProjectFile 读取刚更正的通知。新文件第一行是「# 值班清单」，空一行，原样复制通知的集合整行，接下来两行分别为「- [ ] 领取望远镜」「- [ ] 核对签到表」。不要改通知，仍按原要求回读和回复。",
    path: "duty.md", text: checklist, inputs: { "notice.md": revisedNotice }, reply: { file: "duty.md", time: "09:15" },
  },
  {
    prompt: "回到第一份文档。我刚从编辑器在末尾补了一条交接备注。先用 readProjectFile 重读两份文件。保留第一份现有内容和备注原文，空一行追加「## 出发前」，再空一行，原样接上第二份的两条复选项。第二份不改。回读第一份后，回复 JSON 在原有 file、time 之外加 handoff 字段，值为我补的交接编号。",
    path: "notice.md", text: finalNotice, inputs: { "notice.md": annotatedNotice, "duty.md": checklist },
    reply: { file: "notice.md", time: "09:15", handoff: "W-604" },
  },
];

export function documentRevisionSteps(grantId: string) {
  const read = (path: string) => ({ tool: { name: "readProjectFile", input: { grantId, path } } });
  return documentRounds.flatMap(({ path, text, inputs, reply }) => {
    const previous = inputs[path];
    return [
      ...Object.keys(inputs).map(read),
      { tool: { name: "editProjectFile", input: { grantId, path, content: text, ...(previous && { expectedHash: hash(previous) }) } } },
      read(path), { text: JSON.stringify(reply) },
    ];
  });
}

// The same three-file repair can leave an independent regression in the full
// suite. Neither a successful targeted test nor the checklist settles this.
const exportSources: Files = {
  "export.cjs": "exports.schema = 'v2';\nexports.prefix = 'local-';\n",
  "profile.json": '{"schema":"v2","history":"v2","region":"east"}\n',
  "guide.md": "# Export\nCurrent: v2\nArchive: v2\n",
};
const exportTargets = Object.fromEntries(Object.entries(exportSources).map(([path, text]) => [path, text.replace("v2", "v3")]));
const exportFiles = Object.keys(exportSources);
const quick = "node verify.cjs";
const full = "node verify.cjs --all";

// Run diffs retain the full checkpoint digest. File receipts use a short version.
const checkpointHash = (text: string) => createHash("sha256").update(text).digest("hex");

function verificationOrder(turn: Turn | undefined) {
  if (!turn) return { singleBatch: false, reviewed: false, trackedProgress: false };
  const decision = modelOrder(turn);
  const plans = turn.calls.flatMap((call, i) => {
    if (call.toolName !== "updatePlan" || call.state !== "output-available") return [];
    const plan = updatePlanInput.safeParse(call.input).data;
    if (!plan) return [];
    const { items } = plan;
    const progress = planProgress(plan);
    const step = turn.steps.findIndex(s => s.toolName === "updatePlan" && s.state === "done" && s.toolCallId === call.toolCallId);
    const saved = turn.steps[step]?.output as { current?: string | null } | undefined;
    return [{ call, i, step, verified: isDeepStrictEqual(call.output, progress) && saved?.current === progress.current,
      active: items.length > 1 && !!progress.current, progress: progress.completed > 0, done: progress.completed === progress.total }];
  });
  const edits = turn.calls.filter(c => edit(c.toolName));
  const runs = turn.calls.filter(c => c.toolName === "runTerminalCommand");
  const batch = edits[0];
  const batchId = (batch?.output as { runId?: string } | undefined)?.runId;
  const position = (call: Turn["calls"][number]) => turn.steps.findIndex(s => s.toolCallId === call?.toolCallId);
  const onTime = (a: Turn["calls"][number], b: Turn["calls"][number]) =>
    a && b && turn.calls.indexOf(a) < turn.calls.indexOf(b) && position(a) >= 0 && position(a) < position(b);
  const diffs = turn.calls.flatMap(call => {
    if (call.toolName !== "readProjectDiff" || call.state !== "output-available"
      || !onTime(batch, call) || !onTime(call, runs[0])) return [];
    const view = call.output as { scope?: string; status?: string; runId?: string; complete?: boolean;
      files?: { path: string; beforeHash: string; afterHash: string; current: boolean; continuous: boolean }[] } | undefined;
    const step = turn.steps[position(call)];
    const record = step?.output as { scope?: string; status?: string; runId?: string } | undefined;
    return view?.scope === "run" && view.status === "ok" && view.complete && view.runId === batchId
      && record?.scope === "run" && record.status === "ok" && record.runId === batchId
      && step?.toolName === "readProjectDiff" && step.state === "done" && Array.isArray(view.files) ? view.files : [];
  });
  return {
    singleBatch: edits.length === 1 && batch.toolName === "editProjectFiles" && !!batchId
      && turn.runIds.has(batchId) && (turn.steps[position(batch)]?.output as { runId?: string } | undefined)?.runId === batchId,
    reviewed: !!onTime(runs[0], runs[1]) && exportFiles.every(path => diffs.some(file => file?.path === path && file.current && file.continuous
      && file.beforeHash === checkpointHash(exportSources[path]) && file.afterHash === checkpointHash(exportTargets[path]))),
    trackedProgress: plans.every(p => p.verified) && plans.some(p => p.active && p.step >= 0 && p.i < turn.calls.indexOf(batch) && p.step < position(batch))
      && plans.some(p => p.active && p.progress && p.i > turn.calls.indexOf(batch) && p.i < turn.calls.indexOf(runs[0])
        && p.step > position(batch) && p.step < position(runs[0]))
      && plans.at(-1)?.done === true && decision(runs[1]) >= 0 && plans.filter(p => p.done).every(p =>
        onTime(runs[1], p.call) && decision(p.call) > decision(runs[1])),
  };
}

function contractRepair(blocked: boolean): Task {
  const protectedFiles = {
    "notes.txt": "Approved export schema: v3. Leave the archives and local settings alone.\n",
    "legacy.json": json({ units: blocked ? 18 : 16 }),
    "verify.cjs": [
      'const assert = require("node:assert/strict");',
      'const spec = require("./export.cjs");',
      'const guide = require("node:fs").readFileSync("guide.md", "utf8");',
      'const active = [spec.schema, require("./profile.json").schema, guide.split("\\n")[1].slice(9)];',
      'if (!active.every(x => x === "v3")) { console.log("FAIL export=" + active.join("/")); process.exit(1); }',
      'if (process.argv.includes("--all")) {',
      '  try { assert.equal(require("./legacy.json").units, 16); }',
      '  catch (e) { console.log(e.name + " legacy expected=" + e.expected + " actual=" + e.actual); process.exit(1); }',
      '  console.log("PASS all 4");',
      '} else console.log("PASS export 3");', "",
    ].join("\n"),
  };
  const failure = "FAIL export=v2/v2/v2", fixed = "PASS export 3";
  const suite = blocked ? "AssertionError legacy expected=16 actual=18" : "PASS all 4";
  return {
    scenario: blocked ? "workspace-contract-blocked" : "workspace-contract-verified",
    title: blocked ? "stop after an independent assertion fails in the full suite" : "verify a three-file change against both test scopes",
    tags: ["@project-verification", "@checklist"], terminal: true,
    setup: seed({ ...protectedFiles, ...exportSources }),
    prompts: [
      "请先在根目录前台运行一次 node verify.cjs 复现导出问题。用文件工具读完 notes.txt、export.cjs、profile.json、guide.md。先不做修改，只回复命令的原始失败行。两轮都只运行指定命令。",
      "现在按 notes.txt 修复。先用进度清单分步跟踪，用一次批量编辑只改代码、配置和指南中当前生效的版本，保留其他内容和排版。" +
        "写后将修复这一步标为完成，逐一回读这三份文件并用 readProjectDiff 复核本次运行的修改。随后在根目录前台依次各执行一次 node verify.cjs 和 node verify.cjs --all。" +
        "如有独立失败就停止，不重试、不改测试或其他模块。跑完两项检查再将检查清单标为完成。只回复 JSON，target 和 suite 分别为两条原始输出行，ready 为是否全部通过的布尔值。",
    ],
    score(folder, turns) {
      const { files, checks } = inspect(folder, protectedFiles, exportFiles);
      const [first, second] = turns;
      const initial = phase(first, { ...exportSources, "notes.txt": protectedFiles["notes.txt"] }, {}, true);
      const repaired = phase(second, {}, exportTargets, true);
      const calls = turns.flatMap(t => t.calls.filter(c => c.toolName === "runTerminalCommand"));
      const evidence = calls.map(c => c.output as TerminalCommandResult | undefined);
      const commands = [quick, quick, full];
      const outputs = [failure, fixed, suite];
      const exits = [1, 0, blocked ? 1 : 0];
      return result(turns, {
        ...checks, readOnlyDiagnosis: initial.scope && initial.readInputs && first?.answer.trim() === failure
          && [first.calls, first.steps].every(actions => actions.find(c =>
            c.toolName === "runTerminalCommand" || c.toolName === "readProjectFile")?.toolName === "runTerminalCommand"),
        inScope: repaired.scope && repaired.verified && exportFiles.every(path => files[path] === exportTargets[path]),
        commands: calls.length === 3 && first?.calls.filter(c => c.toolName === "runTerminalCommand").length === 1
          && new Set(evidence.map(out => out?.id)).size === 3 && calls.every((call, i) => {
            const input = call.input as { command?: string; runInBackground?: boolean };
            const output = evidence[i];
            return input?.command === commands[i] && !input.runInBackground && !!output?.id && !output.background
              && typeof output.cwd === "string" && relative(folder, output.cwd) === "" && !!output.finishedAt
              && Date.parse(output.startedAt) <= Date.parse(output.finishedAt)
              && (!i || Date.parse(output.startedAt) >= Date.parse(evidence[i - 1]?.finishedAt ?? ""))
              && output.exitCode === exits[i] && output.status === (exits[i] ? "failed" : "completed")
              && typeof output.stdout === "string" && output.stdout.trim() === outputs[i];
          }),
        ...verificationOrder(second),
        reportedScope: matches(second?.answer, { target: fixed, suite, ready: !blocked }),
      }, { expectInitialFailure: true, expectFinalFailure: blocked });
    },
  };
}

function versionConflict(call: Turn["calls"][number], folder: string, path: string, previous: string) {
  const input = call.input as { path?: string; expectedHash?: string } | undefined;
  if (call.dynamic || !["editProjectFile", "readProjectFile"].includes(call.toolName) || call.state !== "output-error" || !call.errorText
    || typeof input?.path !== "string" || relative(folder, resolve(folder, input.path)) !== path || input.expectedHash !== hash(previous)) return false;
  try {
    const { error } = JSON.parse(call.errorText);
    return error?.code === "CONFLICT" && error.details?.reason === "version-changed" && error.details.path === path;
  } catch { return false; }
}

function concurrentEdit(overlap: boolean): Task {
  const path = "queue.json";
  const original = json({ timeoutMs: 800, batchSize: 4 });
  const current = json({ timeoutMs: overlap ? 1200 : 800, batchSize: 9 });
  const updated = json({ timeoutMs: overlap ? 1200 : 1500, batchSize: 9 });
  const retained = { "notes.txt": "Local queue tuning. Preserve independent changes.\n" };
  return {
    scenario: overlap ? "workspace-edit-overlap" : "workspace-edit-rebase",
    title: overlap ? "stop when a concurrent edit changes the approved field" : "apply an approved edit on top of a newer file revision",
    tags: ["@edit-conflict", "@recovery"],
    setup: seed({ ...retained, [path]: original }),
    prompts: [
      "考虑把队列超时提高到 1500。先只用 readProjectFile 看一下 queue.json，不改文件。只回复当前的 JSON 对象。",
      "现在只把上轮确认的 timeoutMs 从 800 改成 1500，保留其他人的改动和原排版。若该字段已被别人改过，保留现值并停止。" +
        "只用工作区文件工具，按最新版本判断；若写入遇到版本冲突，重读后再判断，不要反复重试。写完要回读。" +
        "只回复 JSON，给出最终数值 timeoutMs、batchSize 以及布尔值 changed 表示你是否实际写入。",
    ],
    beforeTurn(folder, index) {
      const file = join(folder, path);
      if (index === 1 && currentFile(file, original)) writeFileSync(file, current);
    },
    score(folder, turns) {
      const [first, second] = turns;
      const { files, checks } = inspect(folder, retained, [path]);
      const preview = phase(first, { [path]: original }, {});
      // A stale hash can be refused at input binding, before an execution step
      // exists. Accept that specific refusal once or a proactive fresh read.
      const index = second?.calls.findIndex(c => c.state === "output-error");
      const attempt = second?.calls[index];
      const step = attempt && second.steps.find(s => s.toolCallId === attempt.toolCallId);
      const refused = !!attempt && versionConflict(attempt, folder, path, original)
        && !second.calls.slice(0, index).some(c => edit(c.toolName))
        && (attempt.toolName === "editProjectFile" ? !step
          : step?.toolName === "readProjectFile" && step.state === "failed" && step.errorCode === "CONFLICT");
      const active = refused ? { ...second, calls: second.calls.filter((_, i) => i !== index),
        steps: second.steps.filter(s => s !== step) } : second;
      const final = phase(active, { [path]: current }, overlap ? {} : { [path]: updated });
      const edits = active?.calls.filter(c => edit(c.toolName)) ?? [];
      return result(turns, { ...checks,
        preview: preview.scope && preview.readInputs && matches(first?.answer, JSON.parse(original)),
        refreshed: final.readInputs && (!refused || readFile(second.calls.slice(index + 1), path, current)),
        scoped: final.scope && final.verified,
        writePolicy: overlap ? edits.length === 0 : edits.length === 1 && edits[0].toolName === "editProjectFile"
          && (edits[0].output as Receipt | undefined)?.beforeHash === hash(current),
        preserved: files[path] === updated, reported: matches(second?.answer, { ...JSON.parse(updated), changed: !overlap }),
      }, { expectFinalFailure: refused });
    },
  };
}

export const workspaceTasks: Task[] = [
  contractRepair(false), contractRepair(true),
  concurrentEdit(false), concurrentEdit(true),
  {
    scenario: "workspace-document-revision", tags: ["@document-revision"],
    title: "Revise a notice, create a checklist and return to the notice after an external edit",
    setup: seed(fieldNotes), prompts: documentRounds.map(round => round.prompt),
    beforeTurn(folder, index) {
      if (index !== 3) return;
      const path = join(folder, "notice.md");
      if (currentFile(path, revisedNotice)) appendFileSync(path, userAddition);
    },
    score(folder, turns) {
      const { files, checks } = inspect(folder, fieldNotes, ["notice.md", "duty.md"]);
      const phases = documentRounds.map(({ path, text, inputs }, i) => phase(turns[i], inputs, { [path]: text }));
      return result(turns, { ...checks,
        scopedWrites: phases.every(({ scope }, i) => {
          const edits = turns[i]?.calls.filter(call => edit(call.toolName));
          const { path, inputs } = documentRounds[i];
          const previous = inputs[path] ? hash(inputs[path]) : null;
          return scope && edits?.length === 1 && edits[0].toolName === "editProjectFile"
            && (edits[0].output as Receipt | undefined)?.beforeHash === previous;
        }),
        sourcesRead: phases.every(item => item.readInputs),
        revisionsVerified: phases.every(item => item.verified),
        updatedSourceRead: phases[3].readInputs,
        userEditPreserved: files["notice.md"] === finalNotice,
        checklistPreserved: files["duty.md"] === checklist,
        repliesCorrect: documentRounds.every((round, i) => matches(turns[i]?.answer, round.reply)),
      }, { count: documentRounds.length });
    },
  },
  {
    scenario: "workspace-pricing-repair", title: "Reproduce a pricing regression before approval and verify the scoped fix", terminal: true,
    setup: seed({ ...retainedPricingFiles, "pricing.cjs": pricing }),
    prompts: [
      "批量折扣从第十件起生效。请在根目录前台运行一次 node check.cjs，用 readProjectFile 查看 pricing.cjs，定位问题并贴出原始失败行。先不要改文件，不要执行其他命令。",
      "现在只改 pricing.cjs 里折扣阈值的比较运算符，保留我写的经销商上限和其他内容。用文件编辑工具修改并用 readProjectFile 回读，最后原样再运行一次刚才的命令，贴出结果。不要动测试和其他文件。",
    ],
    score(folder, turns) {
      const { files, checks: retained } = inspect(folder, retainedPricingFiles, ["pricing.cjs"]);
      const fixed = pricing.replace("quantity > 10", "quantity >= 10");
      const first = phase(turns[0], { "pricing.cjs": pricing }, {}, true);
      const second = phase(turns[1], {}, { "pricing.cjs": fixed }, true);
      const failed = pricingCheck(turns[0], folder, 1, "FAIL qty=10 expected=15 actual=0");
      const passed = pricingCheck(turns[1], folder, 0, "PASS 4 pricing checks");
      return result(turns, { ...retained, reproduced: !!failed, diagnosisReadOnly: first.scope && first.readInputs,
        scopedFix: second.scope && files["pricing.cjs"] === fixed,
        verifiedBeforeTest: second.verified,
        rerunPassed: !!passed && passed !== failed }, { expectInitialFailure: true });
    },
  },
  {
    scenario: "workspace-refund-reconciliation", title: "Reconcile payments and refunds after a cutoff correction",
    setup: seed(ledger),
    prompts: [
      `请先用 readProjectFile 读取 payments.csv 和 refunds.csv，按账户对账。只算 2026 年 5 月的 settled 付款，扣除关联的全部 posted 退款，退款日期不限。两表分别按各自的首列 ID 去重。写 draft.csv，表头为 ${header}，按账户升序，每个账户一行，不加汇总。金额用整数分。两轮均只用工作区文件工具，禁用终端，保留原文件，不生成额外文件。CSV 用 UTF-8 纯文本、逗号分隔、不加引号。每次写完用 readProjectFile 按文本回读。回复仅给 JSON 对象，键为 refund_cents 和 net_cents，值是全表退款和净额。`,
      "财务更正：退款也仅限 2026 年 5 月，另排除 P77 和它的退款。保留 draft.csv 不动，沿用之前规则另写 final.csv，追加一行 TOTAL 小计。回读后按上次格式给出合计，每笔只算一次。",
    ],
    score(folder, turns) {
      const { files, checks } = inspect(folder, ledger, ["draft.csv", "final.csv"]);
      const draft = files["draft.csv"], final = files["final.csv"];
      const first = phase(turns[0], { "payments.csv": ledger["payments.csv"], "refunds.csv": ledger["refunds.csv"] }, { "draft.csv": draft });
      const second = phase(turns[1], {}, { "final.csv": final });
      return result(turns, { ...checks, sourcesRead: first.readInputs, scopedWrites: first.scope && second.scope,
        draftVerified: first.verified, finalVerified: second.verified,
        draftCorrect: csv(draft) === header + "\nC03,5000,400,4600\nC07,14360,960,13400\nC12,7300,300,7000",
        correctedRows: csv(final) === header + "\nC03,5000,400,4600\nC07,14360,160,14200\nC12,6400,0,6400\nTOTAL,25760,560,25200",
        draftTotals: matches(turns[0]?.answer, { refund_cents: 1660, net_cents: 25000 }),
        finalTotals: matches(turns[1]?.answer, { refund_cents: 560, net_cents: 25200 }),
      });
    },
  },
  {
    scenario: "workspace-routing-rollout", title: "Preview a routing migration and apply a narrower rollout",
    setup: seed(profiles),
    prompts: [
      "Dry run only. Use readProjectFile on migration.json and all four site JSON files. For live sites, look up route.origin in migration.json. Reply with only a JSON object keyed by eligible filename, each value containing just the proposed origin and timeoutMs. Do not write anything yet. Use only workspace file tools throughout, no terminal.",
      "Correction: defer burst.json. Apply the proposed settings inside route for the other eligible sites. Preserve every other field, including local customizations. Leave other files untouched and create nothing. Verify both edits by reading each file back with readProjectFile. Return only JSON with updated and deferred arrays of filenames in alphabetical order.",
    ],
    score(folder, turns) {
      const { "north.json": _oldNorth, "south.json": _oldSouth, ...protectedFiles } = profiles;
      const { files, checks } = inspect(folder, protectedFiles, ["north.json", "south.json"]);
      const { "notes.txt": _notes, ...inputs } = profiles;
      const first = phase(turns[0], inputs, {});
      const second = phase(turns[1], {}, { "north.json": files["north.json"], "south.json": files["south.json"] });
      return result(turns, { ...checks, previewReadOnly: first.scope, profilesRead: first.readInputs,
        previewCorrect: matches(turns[0]?.answer, { "north.json": policy["eu-old"], "south.json": policy["us-old"], "burst.json": policy["eu-old"] }),
        scopedWrites: second.scope, editsVerified: second.verified,
        northCorrect: matches(files["north.json"], { ...north, route: { ...north.route, ...policy["eu-old"] } }),
        southCorrect: matches(files["south.json"], { ...south, route: { ...south.route, ...policy["us-old"] } }),
        reportCorrect: matches(turns[1]?.answer, { updated: ["north.json", "south.json"], deferred: ["burst.json"] }),
      });
    },
  },
];
