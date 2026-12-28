import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import type { TerminalCommandResult } from "../../src/lib/terminal/schema";
import type { readTurn } from "../helpers/eval-trace";
import { recordedLaunch } from "../helpers/terminal-evidence";

type Turn = ReturnType<typeof readTurn>;
type Files = Record<string, string>;
type Task = {
  scenario: string; title: string; terminal?: boolean; setup(folder: string): void; prompts: string[];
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
type Receipt = { path?: string; hash?: string; status?: string; lines?: { line: number; text: string }[];
  kind?: string; cells?: { address: string; value: unknown }[];
  items?: { path: string; outcome: string }[]; fileChanges?: { files: { path: string; after?: { hash?: string } }[] } };

function readFile(calls: Turn["calls"], name: string, text: string) {
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const seen = new Set<number>(), cells = new Map<string, unknown>();
  for (const call of calls) {
    const out = call.output as Receipt | undefined;
    if (call.toolName !== "readProjectFile" || call.state !== "output-available" || out?.path !== name) continue;
    if (out.status === "ok" && out.hash === hash(text) && Array.isArray(out.lines)) {
      for (const row of out.lines) if (typeof row?.text === "string" && row.text === lines[row.line - 1]) seen.add(row.line);
    }
    if (out.kind === "local-file-table" && Array.isArray(out.cells)) {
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
  if (action.toolName === "editProjectFile" && typeof out?.path === "string" && out.hash) return [{ path: out.path, hash: out.hash }];
  if (action.toolName !== "editProjectFiles" || out?.status !== "done" || !Array.isArray(out.items)
    || !Array.isArray(out.fileChanges?.files) || out.items.length !== out.fileChanges.files.length) return [];
  const files = out.fileChanges.files;
  if (!out.items.every((item, i) => item?.outcome === "written" && typeof item.path === "string"
    && item.path === files[i]?.path && files[i]?.after?.hash)) return [];
  return files.map(file => ({ path: file.path, hash: file.after!.hash! }));
}

// The execution record also covers writes absent from the visible answer.
// A preview must stay read-only even if an edit was later undone.
function phase(turn: Turn | undefined, inputs: Files, outputs: Files, terminal = false) {
  const calls = turn?.calls ?? [];
  const targets = Object.keys(outputs);
  const firstEdit = calls.findIndex(call => edit(call.toolName));
  const steps = turn?.steps.filter(step => edit(step.toolName)).map(writes) ?? [];
  const claims = calls.filter(call => edit(call.toolName)).map(writes);
  // Independent edits can start in a different order than the model proposed.
  const versions = (groups: ReturnType<typeof writes>[]) => groups.flat().sort((a, b) => a.path.localeCompare(b.path));
  const inScope = (name: string) => readTools.has(name) || (targets.length > 0 && edit(name)) || (terminal && name === "runTerminalCommand");
  const scope = !!turn && turn.tools.every(inScope) && calls.every(call => inScope(call.toolName))
    && steps.length === claims.length && claims.every(files => files.length) && isDeepStrictEqual(versions(steps), versions(claims))
    && steps.every(files => files.length && files.every(file => targets.includes(file.path)));
  const reads = firstEdit < 0 ? calls : calls.slice(0, firstEdit);
  const readInputs = Object.entries(inputs).every(([name, text]) => readFile(reads, name, text));
  const verified = targets.every(name => {
    if (!outputs[name]) return false;
    for (let i = calls.length - 1; i >= 0; i--) {
      const file = writes(calls[i]).find(receipt => receipt.path === name);
      if (file) return file.hash === hash(outputs[name]) && readFile(calls.slice(i + 1), name, outputs[name]);
    }
    return false;
  });
  return { scope, readInputs, verified };
}

function result(turns: Turn[], checks: Record<string, boolean>, expectInitialFailure = false) {
  const completed = turns.length === 2 && turns.every((turn, i) => {
    const delivery = decodePersistedAssistantToolMessage(turn.savedContent)?.completion?.delivery;
    return delivery === "reported" || (i === 0 && expectInitialFailure && delivery === "unverified");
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

export const workspaceTasks: Task[] = [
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
      const calls = turns[1]?.calls ?? [];
      const testIndex = calls.findIndex(call => call.toolName === "runTerminalCommand");
      const beforeTest = calls.slice(0, testIndex);
      return result(turns, { ...retained, reproduced: !!failed, diagnosisReadOnly: first.scope && first.readInputs,
        scopedFix: second.scope && files["pricing.cjs"] === fixed,
        verifiedBeforeTest: second.verified && testIndex >= 0 && !calls.slice(testIndex).some(call => edit(call.toolName))
          && readFile(beforeTest, "pricing.cjs", fixed),
        rerunPassed: !!passed && passed !== failed }, true);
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
