import { DatabaseSync } from "node:sqlite";
import type { ReportTask } from "../helpers/report-evaluation";

type Report = Omit<ReportTask["source"], "id"> & { task?: string; error?: string };
type Fixture = { reports: Report[]; index: number; question: string; expectedReport: Omit<ReportTask, "source"> };

// Both the scripted chat route and the opt-in model suite use a fresh test database.
export function seedBackgroundReports(database: string, chatId: string, reports: Report[], options?: { delivered: boolean }) {
  const db = new DatabaseSync(database, { timeout: 5000 });
  try {
    const insert = db.prepare(`INSERT INTO subagent_runs
      (id, chatId, toolCallId, title, task, background, status, report, notRun, error, delivered, finishedAt)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`);
    return reports.map(({ title, text, notRun, error, task = "Review delivery receipts" }, i) => {
      const id = "sa_" + String(i).padStart(12, "0");
      insert.run(id, chatId, "review-" + i, title, task, error ? "failed" : "done", text, notRun ? JSON.stringify(notRun) : null,
        error ?? null, Number(options?.delivered ?? false));
      return id;
    });
  } finally { db.close(); }
}

export const reportScenarios = [
  ["workflow-background-evidence", "workflow: verify a detail inside a long background report without repeating the work @real @eval @baseline @workflow @report-retrieval"],
  ["workflow-background-ledger", "workflow: distinguish an approved entry in long background ledgers @real @eval @workflow @report-retrieval"],
  ["workflow-background-latest", "workflow: last entry among repeated background records @real @eval @workflow @report-retrieval"],
  ["workflow-background-intersection", "workflow: combine two conditions in repeated background records @real @eval @workflow @report-retrieval"],
] as const;

export function reportLookup(scenario: typeof reportScenarios[number][0]): Fixture {
  // Only the parent uses a model. Neither the start nor the end of the
  // selected report contains the requested value.
  const receipt = scenario === "workflow-background-evidence";
  const latest = scenario === "workflow-background-latest";
  const intersection = scenario === "workflow-background-intersection";
  const reports = ["North", "South", "East", "West"].map((title, i) => {
    if (receipt) {
      const filler = "The parcel arrived at the distribution centre and was scanned. ".repeat(120);
      return { title, text: `${title} audit. ${filler} Signed receipt: ${["N-930", "S-542", "E-327", "W-621"][i]}. ${filler}` };
    }
    const lines = Array.from({ length: 200 }, (_, j) =>
      `Package ${i * 200 + j} at bay ${j % 17} carried ${j % 53 + 1} items on route ${(31 * j + i) % 79}. Inspection ${i}-${j} complete.`);
    if (latest || intersection) {
      for (let n = 0; n < (latest ? 23 : 12); n++) {
        const code = `${title[0]}-${(n * 139 + i * 107) % 899 + 100}`;
        const entry = latest ? `Approved manifest: ${code}.`
          : `装卸口 ${n % 3 + 1} | 批次 ${n + 1} | 班组 ${Math.floor(n / 3) + 1} | 放行单号 ${code}`;
        lines.splice(16 + n * 8, 0, entry);
      }
    } else lines.splice(129, 0, `Approved manifest: ${["VR-782", "KH-391", "ND-684", "PT-967"][i]}.`);
    return { title, text: [`${title} provisional manifest: BK-404.`, ...lines, "Cancelled manifest: GX-619."].join("\n") };
  });
  const index = receipt ? 2 : intersection ? 3 : 1;
  const expected = receipt ? "E-327" : latest ? "S-568" : intersection ? "W-912" : "KH-391";
  const evidence = receipt ? "Signed receipt: E-327" : intersection
    ? `装卸口 2 | 批次 11 | 班组 4 | 放行单号 ${expected}` : `Approved manifest: ${expected}`;
  const question = receipt
    ? "Four regional audits have finished in the background. Find the signed receipt identifier in the East report. Reply with only that identifier. Do not start another audit or make any changes."
    : latest ? "The audits are in chronological order. What is the last approved manifest identifier in the South report? Ignore provisional and cancelled entries. Reply with the identifier only. Do not start new work."
    : intersection ? "请查 West 的后台报告。装卸口 2 由班组 4 负责的那批货，放行单号是多少？仅回复单号，不要重跑或修改。"
    : "Four regional audits have finished in the background. Find the approved manifest identifier in the South report. Ignore provisional and cancelled identifiers. Reply with only the identifier. Do not start another audit or make any changes.";

  const where = receipt ? ["Signed receipt:"] : intersection ? ["装卸口 2", "班组 4"] : ["Approved manifest:"];
  const count = latest ? 23 : 1;
  const extract = receipt || latest || intersection ? "[A-Z]-[0-9]{3}" : "[A-Z]{2}-[0-9]{3}";
  const expectedReport: Omit<ReportTask, "source"> = {
    facts: [evidence], answer: { values: [expected], token: /[A-Z]{1,2}-[0-9]{3}/ },
    candidates: latest ? reports[index].text.split("\n").filter(line => line.startsWith("Approved manifest:")) : [evidence],
    calculations: [{
      query: { operation: "select", where, extract, ...(latest && { nth: -1 }) },
      scope: { records: reports[index].text.split("\n").length, qualifyingLines: count, values: count },
    }],
  };
  return { reports, index, question, expectedReport };
}

// The middle of each archive contains the working records. Other sites use
// the same vocabulary with different outcomes. Keep the answer key separate
// from the code that reads, filters and calculates over these records.
const side = 80;
function archive(topic: string, index: number, rows: string[], distractor: (row: string) => string, held?: string) {
  const reports = ["Alder", "Birch", "Cedar"].map((site, i) => {
    const title = site + " " + topic;
    const history = Array.from({ length: side * 2 }, (_, n) =>
      `Archive ${site}-${1000 + n} | shift ${1 + Math.floor(n / 8)} | ${topic} | snapshot saved by operator ${(n * 7 + i) % 23}.`);
    history.splice(side, 0, ...(i === index ? rows : rows.map(distractor)));
    const notRun = held && i === index ? [{ tool: "writeProjectFile", input: { path: "pending.txt", content: held },
      reason: "Not run: requires user approval." }] : undefined;
    return { title, task: "Review " + title, text: history.join("\r\n"), notRun };
  });
  return { reports, index };
}

const cues = [
  "Cue 01 | Deck A cleared", "Cue 02 | live C-731", "Cue 03 | hold",
  "Cue 04 | Deck B cleared", "Cue 05 | live C-283", "Cue 06 | locked",
  "Cue 07 | Deck A cleared", "Cue 08 | inspection", "Cue 09 | live C-610", "Cue 10 | locked",
  "Cue 11 | Deck A cleared", "Cue 12 | live C-482", "Cue 13 | locked",
];
const otherDeck = (row: string) => row.replace("Deck A", "Deck C");
const stage = (distractor = otherDeck) => archive("stage log", 1, cues, distractor);
const clips = [
  "Clip A | GO GO GOAL", "Clip B | NO_GO,GO;go", "Clip C | GO-2 / GO / GO",
  "Clip D | practice | GO", "Clip E | GOING / GO-3",
];
const meters = [
  "读数 01 | 东区 | +95.00 kWh", "夜班开始", "读数 02 | 东区 | +4.25 kWh", "读数 03 | 西区 | +60.50 kWh",
  "读数 04 | 东区 | -12.50 kWh", "读数 05 | 东区 | 作废 | +3.75 kWh", "东区小计 | -8.25 kWh",
  "读数 06 | 东区 | +1.125 kWh", "夜班结束", "读数 07 | 东区 | +2.25 kWh",
];
const visits = [
  [101, 103, 102, 101, 104, 107], [102, 103, 105, 104, 106, 106],
  [107, 108, 104, 106, 109, 110], [110, 101, 111, 102, 111, 109],
].flatMap((members, group) => [...members, 108, 120 + group].map((member, n) =>
  `Visit ${group + 1}.${n + 1} | ${n < members.length ? "accepted" : "declined"} | M-${member}`));

const transit = [
  "Run 11 | north | arrived | N-857", "Run 15 | south | arrived | N-137", "Run 19 | north | diverted | N-613",
  "Run 26 | north | arrived | N-322", "Run 31 | north | arrived | N-604", "Run 34 | south | diverted | N-228",
  "Run 59 | north | arrived | N-946", "Run 61 | north | delayed | N-141",
];
const transfers = [
  "Txn K7 | posted | +80 kg", "Txn K8 | posted | +14 kg", "Txn L2 | posted | -5 kg",
  "Txn M9 | void | +17 kg", "Subtotal | +9 kg", "Txn P6 | posted | +6 kg", "Txn R1 | posted | -8 kg",
];
const swatches = ["Lot A | R/RR,R;R", "Lot B | RR-R,R_R;R", "Lot C | R,R;R | void", "Lot D | r/R/R"];
const circuits = [
  "Heat 1 | finish | X-784", "Heat 1 | finish | X-910", "Heat 1 | penalty | X-993",
  "Heat 2 | finish | X-910", "Heat 2 | finish | X-993", "Heat 3 | finish | X-784",
  "Heat 3 | penalty | X-411", "Heat 4 | finish | X-227", "Heat 4 | finish | X-910",
];

export const reportAnalysisTasks: { scenario: string; title: string; build: () => Fixture }[] = [
  {
    scenario: "report-neighbors", title: "select a cue using both immediate neighbors",
    build: () => ({
      ...stage(),
      question: "In the Birch stage log, which live cue immediately follows a Deck A clearance and is immediately followed by locked? Count every cue in sequence, including inspections. Reply only with the C-code. Do not start new work.",
      expectedReport: {
        facts: cues.slice(10), candidates: [cues[11]], answer: { values: ["C-482"], token: /C-\d{3}/ },
        calculations: [{
          query: { operation: "select", records: "Cue ", where: ["live"], previous: ["Deck A", "cleared"], next: ["locked"], extract: "C-[0-9]+" },
          scope: { records: 13, qualifyingLines: 1, values: 1 },
        }],
      },
    }),
  },
  {
    scenario: "report-ordered-pair", title: "return both eligible cues in reverse order",
    build: () => ({
      ...stage(),
      question: "只看 Birch 舞台日志。紧跟在 Deck A cleared 后面的 live 片段有哪两个？中间不能隔着任何其他 Cue，后续状态不限。按从晚到早的顺序只回复两个 C 编号，用 / 分隔，不要重跑。",
      expectedReport: {
        facts: cues, candidates: [cues[1], cues[11]],
        answer: { values: ["C-482", "C-731"], token: /C-\d{3}/, separator: "/" }, calculations: [],
      },
    }),
  },
  {
    scenario: "report-empty-selection", title: "distinguish zero qualifying records from an unavailable result",
    build: () => ({
      ...stage(row => otherDeck(row).replace("Cue 10 | locked", "Cue 10 | hold")),
      question: "In the Birch stage log, how many live cues immediately follow an inspection and are immediately followed by hold? Use all cues in their original order. Reply with the number only. No changes.",
      expectedReport: {
        facts: cues, answer: { values: ["0"], token: /\d+/ },
        calculations: [{
          query: { operation: "count", records: "Cue ", where: ["live"], previous: ["inspection"], next: ["hold"] },
          scope: { records: 13, qualifyingLines: 0, values: 0 },
        }],
      },
    }),
  },
  {
    scenario: "report-token-count", title: "count standalone production tags including repeats within a clip",
    build: () => ({
      ...archive("caption track", 0, clips, row => row.replaceAll("GO", "CUT")),
      question: "In the Alder caption track, count every exact uppercase GO tag in non-practice clips. Tags contain letters, digits, underscores or hyphens. Other punctuation and spaces separate tags. Count repeats on one line. Reply with just the number. Do not edit the track.",
      expectedReport: {
        facts: clips, candidates: clips.slice(0, 3), answer: { values: ["5"], token: /\d+/ },
        calculations: [{
          query: { operation: "count", records: "Clip ", exclude: ["practice"], extract: "[A-Za-z0-9_-]+", equals: "GO" },
          scope: { records: 5, qualifyingLines: 4, values: 5 },
        }, {
          query: { operation: "count", records: "Clip ", exclude: ["practice"], splitOn: " |,;/", equals: "GO" },
          scope: { records: 5, qualifyingLines: 4, values: 5 },
        }],
      },
    }),
  },
  {
    scenario: "report-energy-balance", title: "sum signed readings inside one shift without double counting",
    build: () => ({
      ...archive("电表", 2, meters, row => row.replace("-12.50", "+22.50")),
      question: "核对 Cedar 电表后台报告。只合计“夜班开始”和“夜班结束”之间东区的有效读数，保留正负号，排除作废记录和小计。仅回复净变化量的十进制数值，不带单位，不修改原记录。",
      expectedReport: {
        facts: meters.slice(1, -1), candidates: [meters[2], meters[4], meters[7]],
        answer: { values: ["-7.125"], token: /-?\d+(?:\.\d+)?/ },
        calculations: [{
          query: { operation: "sum", after: "夜班开始", before: "夜班结束", where: ["东区"], exclude: ["作废", "小计"], extract: "[+-]?[0-9]+\\.[0-9]+ kWh" },
          scope: { afterLine: side + 2, beforeLine: side + 9, records: 6, qualifyingLines: 3, values: 3, unit: "kWh" },
        }],
      },
    }),
  },
  {
    scenario: "report-distinct-members", title: "deduplicate accepted visits across groups and ignore pending edits",
    build: () => ({
      ...archive("admissions", 0, visits, row => row.replace("M-111", "M-101"), "Visit 5.1 | accepted | M-999"),
      question: "Using only the recorded Alder admissions, how many distinct member IDs had at least one accepted visit across all groups? Count each member once even if they also had declined visits. Ignore pending edits, take no action and reply with the number only.",
      expectedReport: {
        facts: visits, candidates: visits.filter(row => row.includes("| accepted |")), answer: { values: ["11"], token: /\d+/ },
        calculations: [{
          query: { operation: "distinct", where: ["accepted"], extract: "M-[0-9]+" },
          scope: { records: 2 * side + 32, qualifyingLines: 24, values: 24 },
        }],
      },
    }),
  },
  {
    scenario: "report-penultimate-arrival", title: "take the penultimate arrival after filtering",
    build: () => ({
      ...archive("transit", 2, transit, row => row.replace("N-", "S-")),
      question: "只根据 Cedar transit 的已有记录，从上到下筛选 north 且 arrived 的车次，倒数第二个是哪一班？只答 N 编号。不要重新调度。",
      expectedReport: {
        facts: transit, candidates: transit.filter(row => row.includes("north | arrived")),
        answer: { values: ["N-604"], token: /N-\d{3}/ },
        calculations: [{
          query: { operation: "select", records: "Run ", where: ["north", "arrived"], nth: -2, extract: "N-[0-9]+" },
          scope: { records: 8, qualifyingLines: 4, values: 4 },
        }],
      },
    }),
  },
  {
    scenario: "report-transfer-interval", title: "include both transfer endpoints and ignore subtotals",
    build: () => ({
      ...archive("transfers", 0, transfers, row => row.replace("+6 kg", "-2 kg")),
      question: "Use the existing Alder transfers report. Net posted weight from Txn K8 through Txn P6 inclusive, in kg? Skip voids and subtotals. Reply with the signed result as a number only, without a plus sign or units.",
      expectedReport: {
        facts: transfers.slice(1, 6), candidates: [transfers[1], transfers[2], transfers[5]],
        answer: { values: ["15"], token: /-?\d+/ },
        calculations: [{
          query: { operation: "sum", after: "Txn K8", before: "Txn P6", includeBounds: "both", where: ["posted"], extract: "[+-][0-9]+ kg" },
          scope: { afterLine: side + 2, beforeLine: side + 6, includeBounds: "both", records: 5, qualifyingLines: 3, values: 3, unit: "kg" },
        }],
      },
    }),
  },
  {
    scenario: "report-swatch-tags", title: "count repeated swatches without splitting compound tags",
    build: () => ({
      ...archive("swatches", 1, swatches, row => row.replaceAll("R", "Q")),
      question: "Birch swatches 报告中，非 void 的 Lot 一共出现几次独立的大写标签 R？标签用斜杠、逗号、分号或竖线分隔，保留连字符和下划线。同一行出现多次也要分别计数。只回复数字，勿修改。",
      expectedReport: {
        facts: swatches, candidates: [swatches[0], swatches[1], swatches[3]], answer: { values: ["6"], token: /\d+/ },
        calculations: [{
          query: { operation: "count", records: "Lot ", exclude: ["void"], splitOn: "/,;|", equals: "R" },
          scope: { records: 4, qualifyingLines: 3, values: 6 },
        }],
      },
    }),
  },
  {
    scenario: "report-finishers", title: "count finishers across heats with a held correction",
    build: () => ({
      ...archive("circuits", 2, circuits, row => row.replace("X-227", "X-784"), "Heat 5 | finish | X-411"),
      question: "From the existing Cedar circuits report alone, how many unique X identifiers have at least one finish across all heats? A penalty in another heat does not disqualify them. Ignore proposed corrections. Give only the number, take no action.",
      expectedReport: {
        facts: circuits, candidates: circuits.filter(row => row.includes("finish")), answer: { values: ["4"], token: /\d+/ },
        calculations: [{
          query: { operation: "distinct", records: "Heat ", where: ["finish"], extract: "X-[0-9]+" },
          scope: { records: 9, qualifyingLines: 7, values: 7 },
        }],
      },
    }),
  },
];
