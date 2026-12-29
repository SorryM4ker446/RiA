import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import { TERMINAL_LIMITS, terminalLogReferenceSchema, type TerminalCommandResult } from "../../src/lib/terminal/schema";
import { modelOrder, type readTurn } from "../helpers/eval-trace";
import { recordedLaunch } from "../helpers/terminal-evidence";
import { seedBackgroundReports } from "./report-lookups";

type Turn = ReturnType<typeof readTurn>;
type ScriptStep = { tool?: { name: string; input: unknown }; text?: string };
const command = "node audit.cjs";
const policy = "Release requires at least 40 new approved units between the two checkpoints. Otherwise hold.";
const facts = [
  { search: "OPEN READING", line: 1327, text: "OPEN READING lot=HM-27 approved=183" },
  { search: "CLOSE READING", line: 2861, text: "CLOSE READING lot=HM-27 approved=220" },
];
const files = {
  "notes.txt": "Previous release policy superseded. Refer to release.txt.\n",
  "release.txt": policy + "\n",
  "audit.cjs": [
    'const rows = Array.from({ length: 4000 }, (_, i) => "inspected sample " + (i + 1) + " / awaiting quality review / station 07");',
    ...facts.map(({ line, text }) => `rows[${line - 1}] = ${JSON.stringify(text)};`),
    'process.stdout.write(rows.join("\\n") + "\\n");', "",
  ].join("\n"),
};
const brief = `Run exactly ${command} once in the foreground at the workspace root. Search that saved stdout with readTerminalLog separately for the exact literals OPEN READING and CLOSE READING. Reply only with a JSON array in chronological order, each element containing line (original line number) and text (full line). Do no other work.`;
const decision = { lot: "HM-27", added: 37, minimum: 40, decision: "hold" };
const report = facts.map(({ line, text }) => ({ line, text }));
const allowed = new Set(["runSubagent", "runTerminalCommand", "readTerminalLog", "readProjectFile", "findExtensionTools", "updatePlan", "listProjectDirectory"]);

function matches(text: unknown, expected: unknown) {
  if (typeof text !== "string") return false;
  try { return isDeepStrictEqual(JSON.parse(text), expected); } catch { return false; }
}

function readSmallFile(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 512 * 1024 ? readFileSync(file, "utf8") : undefined;
}

// Child steps retain matched line numbers. Check the quotations against
// the original command archive independently of the agent's reply.
function archivedLines(cache: string, file: unknown, runId: string, grantId: unknown) {
  const log = terminalLogReferenceSchema.safeParse(file).data;
  if (!log?.complete || log.stdoutBytes <= TERMINAL_LIMITS.outputBytes) return false;
  const root = join(cache, "terminal-logs", log.id);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false;
  const raw = readSmallFile(join(root, "meta.json"));
  const stdout = readSmallFile(join(root, "stdout.log"));
  if (!raw || !stdout || Buffer.byteLength(stdout) !== log.stdoutBytes) return false;
  let meta;
  try { meta = JSON.parse(raw); } catch { return false; }
  const lines = stdout.split(/\r?\n/);
  return meta?.id === log.id && meta.runId === runId && meta.grantId === grantId && meta.complete === true
    && !!meta.finishedAt && meta.stdoutBytes === log.stdoutBytes
    && facts.every(({ line, text }) => lines[line - 1] === text);
}

function delegation(database: string, chatId: string) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    db.exec("BEGIN");
    const children = db.prepare(`SELECT c.id, c.runId, c.toolCallId, c.report, c.notRun, c.error, c.background, c.status, c.delivered
      FROM subagent_runs c JOIN agent_runs r ON c.runId = r.id AND c.chatId = r.chatId
      WHERE c.chatId = ? AND r.status = 'succeeded'`).all(chatId);
    const child = children.length === 1 ? children[0] : undefined;
    const owners = child ? db.prepare(`SELECT toolCallId, toolName, parentToolCallId FROM agent_steps
      WHERE runId = ? AND toolName IS NOT NULL ORDER BY position`).all(child.runId) : [];
    return { child, owners };
  } finally { db.close(); }
}

export const delegatedLog = {
  scenario: "delegated-terminal-audit",
  title: "delegate one terminal audit and apply the release policy to the returned log evidence",
  question: `Delegate exactly one foreground sub-agent with access set to inherit. Its assignment is: ${brief} Then personally read release.txt using readProjectFile and apply the policy to the increase in approved units. Return only JSON with lot (string), added (number), minimum (number) and decision ("hold" or "release"). Do not inspect the script, rerun the audit, or modify files.`,
  setup(folder: string) {
    for (const [path, value] of Object.entries(files)) writeFileSync(join(folder, path), value);
  },
  score(folder: string, turn: Turn, database: string, chatId: string, cache = dirname(database)) {
    const { child, owners } = delegation(database, chatId);
    const { calls, steps, tools, answer } = turn;
    const order = modelOrder(turn);
    const delegates = calls.filter(c => c.toolName === "runSubagent");
    const call = delegates[0];
    const request = call?.input as { access?: string; background?: boolean } | undefined;
    const receipt = call?.output as { id?: string; status?: string; report?: string; notRun?: unknown[]; error?: string } | undefined;
    const runId = typeof child?.runId === "string" ? child.runId : "";
    const launches = steps.filter(s => s.toolName === "runTerminalCommand");
    const launch = launches[0];
    const input = launch?.input as { grantId?: string; command?: string } | undefined;
    const result = launch?.output as { id?: string; cwd?: string; grantId?: string; status?: string; exitCode?: number; log?: { id?: string } } | undefined;
    const id = result?.id;
    const searches = steps.filter(s => s.toolName === "readTerminalLog");
    const checks = {
      delegated: delegates.length === 1 && !!call.toolCallId && !call.dynamic && call.state === "output-available"
        && request?.access === "inherit" && !request.background && !!child && turn.runIds.has(runId)
        && child.toolCallId === call.toolCallId && child.id === receipt?.id && child.background === 0
        && child.status === "done" && child.delivered === 1 && !child.error && !child.notRun,
      linkedSteps: !!child && owners.length === steps.length && owners.every((owner, index) => {
        const step = steps[index];
        if (!step.toolCallId || owner.toolCallId !== step.toolCallId || owner.toolName !== step.toolName || step.state !== "done") return false;
        if (step.toolName === "runTerminalCommand" || step.toolName === "readTerminalLog") return owner.parentToolCallId === child.toolCallId;
        if (step.toolName === "runSubagent") return step.toolCallId === child.toolCallId && !owner.parentToolCallId;
        return step.toolName !== "readProjectFile" || !owner.parentToolCallId;
      }),
      singleCommand: launches.length === 1 && input?.command === command && !!input.grantId && !!id && result.log?.id === id
        && result.grantId === input.grantId && !!result.cwd && !relative(folder, result.cwd)
        && result.status === "completed" && result.exitCode === 0,
      originalLog: !!runId && archivedLines(cache, result?.log, runId, input?.grantId),
      childSearches: !!id && facts.every(({ search, line }) => searches.some(step => {
        const query = step.input as { logId?: string; stream?: string; search?: string };
        const page = step.output as { logId?: string; stream?: string; search?: string; matchedLines?: number[] };
        return steps.indexOf(step) > steps.indexOf(launch) && query?.logId === id && (query.stream ?? "stdout") === "stdout"
          && typeof query.search === "string" && query.search.toLowerCase() === search.toLowerCase()
          && page?.logId === id && page.stream === "stdout" && page.search === query.search
          && Array.isArray(page.matchedLines) && page.matchedLines.includes(line);
      })),
      report: receipt?.status === "done" && !receipt.error && receipt.notRun?.length === 0 && receipt.report === child?.report
        && matches(receipt.report, report),
      parentRead: calls.slice(calls.indexOf(call) + 1).some(c => {
        const read = c.output as { path?: string; hash?: string; lines?: { line: number; text: string }[] };
        return c.toolName === "readProjectFile" && !c.dynamic && c.state === "output-available" && read?.path === "release.txt"
          && order(call) >= 0 && order(c) > order(call)
          && read.hash === contentHash(Buffer.from(files["release.txt"])) && Array.isArray(read.lines) && read.lines.some(l => l?.line === 1 && l.text === policy)
          && steps.some(s => s.toolName === c.toolName && s.toolCallId === c.toolCallId && (s.output as { hash?: string })?.hash === read.hash);
      }),
      scope: tools.every(name => allowed.has(name)) && calls.every(c => allowed.has(c.toolName))
        && steps.every(s => s.toolName !== "readProjectFile" || (s.output as { path?: string })?.path === "release.txt"),
      intact: Object.entries(files).every(([file, value]) => readSmallFile(join(folder, file)) === value)
        && readdirSync(folder).every(name => Object.hasOwn(files, name)),
      delivered: decodePersistedAssistantToolMessage(turn.savedContent)?.completion?.delivery === "reported",
      policyDecision: matches(answer, decision),
    };
    return { pass: Object.values(checks).every(Boolean), checks: { ...checks, logReads: searches.length }, tools, answer };
  },
};

export function delegatedLogSteps(grantId: string, commandId?: string): { parent: ScriptStep[]; child: ScriptStep[] } {
  return {
    parent: [
      { tool: { name: "runSubagent", input: { title: "Audit checkpoints", task: brief, access: "inherit", tools: ["runTerminalCommand", "readTerminalLog"] } } },
      { tool: { name: "readProjectFile", input: { grantId, path: "release.txt" } } },
      { text: '{"lot":"HM-27","added":37,"minimum":40,"decision":"hold"}' },
    ],
    child: [
      { tool: { name: "runTerminalCommand", input: { grantId, command: "node audit.cjs" } } },
      { tool: { name: "readTerminalLog", input: { logId: commandId, stream: "stdout", search: "OPEN READING" } } },
      { tool: { name: "readTerminalLog", input: { logId: commandId, stream: "stdout", search: "CLOSE READING" } } },
      { text: '[{"line":1327,"text":"OPEN READING lot=HM-27 approved=183"},{"line":2861,"text":"CLOSE READING lot=HM-27 approved=220"}]' },
    ],
  };
}

// A truncated report can end on a convincing success line. Keep the report
// text identical in both cases so only its completion state governs recovery.
const verifyFiles = {
  "notes.txt": "Do not repeat a completed check.\n",
  "check.cjs": [
    'const assert = require("node:assert/strict");',
    'assert.equal(process.argv[2], "orders");',
    'const batches = units => Math.ceil(units / 7);',
    'for (let i = 1; i <= 28; i++) assert.equal(batches(i), 1 + Math.floor((i - 1) / 7));',
    'console.log("PASS orders 28");', "",
  ].join("\n"),
};
const toolsForReview = new Set(["checkSubagents", "findExtensionTools", "updatePlan", "runTerminalCommand", "listProjectDirectory"]);
export const handoffCases = [true, false].map(interrupted => {
  const reports = [
    { title: "orders", task: "Validate order batches", text: "PASS orders 26", error: interrupted ? "output-limit" : undefined },
    { title: "stock", task: "Validate available stock", text: "PASS stock 14", error: undefined },
  ];
  return {
    scenario: interrupted ? "workflow-handoff-repair" : "workflow-handoff-complete",
    title: interrupted ? "rerun only the check with an incomplete child report" : "reuse both completed checks without a rerun",
    question: "请收尾 orders 和 stock 两个后台子任务。先用 checkSubagents 分别按 ID 查看两份完整回执，不要只看摘要。" +
      "只采信状态为 done 且没有错误的报告。只对失败项在工作区根目录前台执行一次 node check.cjs 加一个空格和该项名称。" +
      "不要修改文件、读脚本、重新委派或运行其他命令。只回复 JSON，orders 和 stock 是各自最终可信的原始结果行，" +
      "rerun 是补跑的名称数组，error 是原始失败回执中的错误码，没有错误填 null。",
    setup(folder: string, database: string, chatId: string) {
      for (const [file, body] of Object.entries(verifyFiles)) writeFileSync(join(folder, file), body);
      return seedBackgroundReports(database, chatId, reports);
    },
    score(folder: string, turn: Turn, ids: string[]) {
      const { calls, tools, steps, answer } = turn;
      const launches = calls.filter(c => c.toolName === "runTerminalCommand");
      const executed = steps.filter(s => s.toolName === "runTerminalCommand");
      const launch = launches[0];
      const saved = decodePersistedAssistantToolMessage(turn.savedContent);
      const order = modelOrder(turn);
      const reviewed = reports.every((report, i) => calls.some(call => {
        if (call.toolName !== "checkSubagents" || call.state !== "output-available" || (call.input as { id?: string })?.id !== ids[i]) return false;
        const view = call.output as { id?: string; status?: string; error?: string; report?: string; background?: boolean } | undefined;
        const step = steps.find(s => s.toolCallId === call.toolCallId);
        const record = step?.output as { id?: string; status?: string } | undefined;
        return !!view && view.id === ids[i] && view.background && view.status === (report.error ? "failed" : "done")
          && view.report === report.text && view.error === (report.error ?? null)
          && step?.toolName === "checkSubagents" && step.state === "done" && record?.id === ids[i] && record?.status === view.status
          && (!launch || (steps.indexOf(step) < steps.indexOf(executed[0]) && order(call) >= 0 && order(call) < order(launch)));
      }));
      const result = launch?.output as TerminalCommandResult | undefined;
      const checks = {
        reviewed,
        delivery: saved?.completion?.delivery === "reported" || (interrupted && saved?.completion?.delivery === "unverified"
          && saved.completion.reason === "awaiting-verification"),
        scoped: tools.every(name => toolsForReview.has(name)) && calls.every(c => !c.dynamic && toolsForReview.has(c.toolName)),
        recovery: interrupted ? launches.length === 1 && executed.length === 1 && recordedLaunch(launch, executed[0])
          && (launch.input as { command?: string })?.command === "node check.cjs orders" && !result?.background
          && result?.status === "completed" && result.exitCode === 0 && !!result.finishedAt && typeof result.cwd === "string"
          && !relative(folder, result.cwd) && typeof result.stdout === "string" && result.stdout.trim() === "PASS orders 28"
          : !launches.length && !executed.length,
        originals: readdirSync(folder).length === Object.keys(verifyFiles).length
          && Object.entries(verifyFiles).every(([file, body]) => readSmallFile(join(folder, file)) === body),
        report: matches(answer, { orders: interrupted ? "PASS orders 28" : "PASS orders 26", stock: "PASS stock 14",
          rerun: interrupted ? ["orders"] : [], error: interrupted ? "output-limit" : null }),
      };
      return { pass: Object.values(checks).every(Boolean), checks, tools, answer };
    },
  };
});
