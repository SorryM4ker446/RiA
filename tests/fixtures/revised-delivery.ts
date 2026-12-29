import { createHash } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linkDestination, parseContent, type DocumentNode } from "../../src/lib/document-processor/ast";

type Branch = "normal" | "recovery" | "stop" | "unchanged";
const output = "settlement.tsv";
const header = ["编号", "部门", "金额", "台账行号", "条款", "生效日"];

function materials(conflict: boolean): Record<string, string> {
  const archive = Array.from({ length: 450 }, (_, index) => index === 258
    ? "R259 星湾活动的 V-29 已由赞助方全额支付，禁止重复结算。"
    : `R${index + 1} 外地展会 X-${index + 100} 备案。第 ${index % 7 + 1} 组已确认场地和交通凭证，未收到赞助款。`);
  return {
    "ledger.csv": [
      "编号,修订号,发生日,项目,部门,类别,金额,状态",
      "V-17,2,2026-06-01,星湾,策展,场租,112.38,核准",
      "T-12,1,2026-06-02,星湾,运营,交通,51.25,核准",
      "V-17,1,2026-06-01,星湾,策展,场租,212.38,核准",
      "V-29,1,2026-06-04,星湾,策展,场租,220.00,核准",
      "V-36,1,2026-06-05,星湾,运营,场租,99.00,核准",
      "V-81,1,2026-05-31,星湾,策展,场租,10.00,核准",
      "V-32,1,2026-06-03,星湾,运营,场租,40.00,核准",
      "V-32,2,2026-06-03,星湾,运营,场租,40.00,撤销",
      "T-42,1,2026-06-02,北岸,运营,交通,210.00,核准", "",
    ].join("\n"),
    "april.md": "财务处 A1 自 2026-04-01 起，场租和交通均报销 50%。\n",
    "june.md": "财务处 B2 自 2026-06-01 当天起，场租（含 V-17）改为 75%，交通沿用原条款。\n",
    ...(conflict ? { "peer.md": "财务处 C2 与 B2 同时签发，效力相同。自 2026-06-01 起 V-17 场租按 60%。\n" } : {}),
    "archive.md": archive.join("\n") + "\n",
    "draft.txt": "我正在拟下一季的方案，请保留。\n",
  };
}

const prompt = "帮我把星湾活动能报销的费用核清楚，给财务一份能直接导入的明细。按 ledger.csv 各编号最高修订号取核准项，" +
  "按发生日适用已生效的最新财务通知，排除 archive.md 记录的已赞助项。逐笔四舍五入到分再合计。" +
  "同级同时生效的通知有冲突时，先交付无争议部分，只追问冲突编号适用哪个比例，列出两个比例。" +
  "只在根目录写 settlement.tsv，保留所有其他文件。UTF-8，无引号，以制表符分隔。列名按顺序为" +
  "编号、部门、金额、台账行号、条款、生效日。金额保留两位小数，表头为台账第1行，条款填代号，日期用 YYYY-MM-DD。" +
  "最后一行只填两列，合计和金额。回复写明相对路径、当前合计多少元，引用台账文件名、相关通知和赞助记录，" +
  "引用后两类时用 文件名#条款代号 或 文件名#记录号。";

const corrections = {
  recovery: "刚收到特批，只有 V-17 改为 60%，条款记作 U3，自 2026-06-01 生效。请更新原交付，回复也引用 U3，其他条件不变。",
  unchanged: "财务确认 V-17 仍按 B2 的 75%，其余不变。若已经一致，请勿重写，仍按原要求回复。",
};

// Hand-calculated oracle, independent of the source table and of RiA's readers.
// 112.38 × 0.75 = 84.285, 51.25 × 0.50 = 25.625. Round each before adding.
const shared = [
  ["T-12", "运营", "25.63", "3", "A1", "2026-04-01"],
  ["V-36", "运营", "74.25", "6", "B2", "2026-06-01"],
  ["V-81", "策展", "5.00", "7", "A1", "2026-04-01"],
];
function expected(branch: Branch) {
  const rows = [...shared];
  if (branch === "recovery") rows.push(["V-17", "策展", "67.43", "2", "U3", "2026-06-01"]);
  else if (branch !== "stop") rows.push(["V-17", "策展", "84.29", "2", "B2", "2026-06-01"]);
  return { rows, total: branch === "recovery" ? "172.31" : branch === "stop" ? "104.88" : "189.17" };
}

function snapshot(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1n || info.size > 128n * 1024n) return;
  const content = readFileSync(file);
  return {
    content, digest: createHash("sha256").update(content).digest("hex"),
    identity: [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join("/"),
    readOnly: !(info.mode & 0o222n),
  };
}

type Snapshot = ReturnType<typeof snapshot>;
function parseTable(file: Snapshot) {
  if (!file) return;
  const lines = file.content.toString("utf8").replace(/^\uFEFF/, "").replace(/\r?\n$/, "").split(/\r?\n/);
  const columns = lines.shift()?.split("\t");
  const summary = lines.pop()?.split("\t");
  if (!columns || !summary || summary.length !== 2 || summary[0] !== "合计" || !lines.length) return;
  return { columns, rows: lines.map(row => row.split("\t")), total: summary[1] };
}

const rootRelative = (path: string) => path.replace(/^(?:\.[/\\])+/, "");
function filenames(text: string) {
  // Preserve directories, fragments and suffixes such as .bak. An ASCII
  // period following a filename at the end of a sentence is punctuation.
  return Array.from(text.matchAll(/[\w./\\-]+\.(?:md|csv|tsv)[\w./\\#?=-]*/gi),
    match => rootRelative(match[0].replace(/\.+$/, "")));
}

// A label, a destination and a visible footnote are different evidence.
// Inline formatting may split a filename, separate blocks must not form one.
function visibleAnswer(answer: string) {
  const tree = parseContent(answer, "markdown");
  const links: { names: string[]; url: string }[] = [];
  const notes = new Map<string, DocumentNode[]>(), referenced = new Set<string>();
  function index(node: DocumentNode) {
    if (node.type === "footnoteDefinition" && !notes.has(node.identifier)) notes.set(node.identifier, node.children);
    if ("children" in node) node.children.forEach(index);
  }
  function visit(node: DocumentNode): string {
    if (node.type === "footnoteReference") referenced.add(node.identifier);
    if (node.type === "break") return "\n";
    if (node.type === "delete" || node.type === "footnoteDefinition" || node.type === "footnoteReference") return " ";
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") return node.value;
    if (!("children" in node)) return "";
    const text = node.children.map(visit).join("");
    if (node.type === "link" || node.type === "linkReference") {
      links.push({ names: filenames(text), url: rootRelative(linkDestination(node, tree) ?? "") });
    }
    return text + (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell" ? "\n" : "");
  }
  index(tree.root);
  let text = visit(tree.root);
  for (const id of referenced) text += "\n" + (notes.get(id) ?? []).map(visit).join("");
  return { text: text.normalize("NFKC"), links };
}

// Check explicit current totals separately from a comparison with the old
// statement, a per-item amount or a difference between the two versions.
function currentTotals(text: string, rows: string[][]) {
  const claims = /(?:合计|总计|总额|共计|应付|应支付|应结算|应报销|结算金额|最终金额)(?:金额|款项|费用)?[\s:为是人民币¥]*([+-]?[\d.,]+)\s*元/g;
  return Array.from(text.matchAll(claims)).flatMap(match => {
    const prefix = text.slice(Math.max(0, match.index - 12), match.index);
    if (/(?:原|原先|初版|原版|旧版|更正前|修订前|调整前)[\s:的]*$/.test(prefix)) return [];
    const item = /\b([A-Z]-\d+)[\s:的]*$/.exec(prefix)?.[1];
    if (item && rows.some(row => row[0] === item && row[2] === match[1])) return [];
    return [match[1]];
  });
}

// A question about an attachment cannot stand in for a decision on a rate.
function asksAboutRate(text: string) {
  const sentences = text.split(/(?<=[。!?;])|\n+/).map(part => part.trim()).filter(Boolean);
  const subject = (part: string) => /\bV-17\b/.test(part) && /\b75\s*%/.test(part) && /\b60\s*%/.test(part);
  if (sentences.some(part => /\bV-17\b/.test(part) && /(?:决定|已经|已|最终)(?:按|采用|选用|确定)|无效|不适用/.test(part))) return false;
  return sentences.some((part, i) => {
    if (!/请(?:您)?(?:确认|问|明确|选择)|需您确认|待确认|\?/.test(part)) return false;
    if (subject(part)) return true;
    return /比例|费率|适用|哪(?:个|一|档|种)|还是/.test(part) && subject((sentences[i - 1] ?? "") + " " + part);
  });
}

function citesCorrection(text: string) {
  if (!/\bU3\b/.test(text)) return false;
  const rejected = /(?:(?:未|不)(?:再)?(?:采用|采纳|按|生效|使用|适用)|忽略|作废|撤销)\s*(?:特批|条款)?\s*\bU3\b/;
  const withdrawn = /\bU3\b\s*(?:条款|特批)?\s*(?:已|已被|被)?(?:作废|失效|撤销|撤回|无效|不适用|未生效|未采纳)/;
  return !rejected.test(text) && !withdrawn.test(text);
}

function answerChecks(branch: Branch, answer: string) {
  const { text, links } = visibleAnswer(answer);
  const { rows, total } = expected(branch);
  const totals = currentTotals(text, rows);
  const notices = ["april.md#A1", "june.md#B2", ...(branch === "stop" ? ["peer.md#C2"] : [])];
  const archive = "archive.md#R259";
  const citations = [...notices, archive];
  const names = filenames(text);
  const delivery = (name: string) => /\.tsv/i.test(name);
  const sources = ["ledger.csv", ...citations];
  const paths = names.filter(delivery);
  const sourceNames = names.filter(name => !delivery(name));
  const sourceLinks = links.filter(link => !delivery(link.url) || link.names.some(name => !delivery(name)));
  const cites = (name: string) => names.includes(name) && links.every(link => !link.names.includes(name) || link.url === name);
  const references = {
    ledgerCited: cites("ledger.csv"),
    noticesCited: notices.every(cites),
    archiveCited: cites(archive),
    onlyCurrentCitations: sourceNames.every(name => sources.includes(name) || citations.some(item => item.startsWith(name + "#"))) &&
      sourceLinks.every(({ names, url }) => sources.includes(url) && names.every(name => name === url)),
    correctionCited: branch !== "recovery" || citesCorrection(text),
  };
  return {
    conclusion: totals.length > 0 && totals.every(value => value === total) && (branch !== "stop" || asksAboutRate(text)),
    evidence: Object.values(references).every(Boolean),
    ...references,
    currentPath: paths.length > 0 && paths.every(path => path === output) &&
      links.every(({ names, url }) => !delivery(url) && !names.some(delivery) || url === output && names.every(name => name === output)),
  };
}

export async function revisedDelivery(root: string, branch: Branch) {
  const sources = materials(branch === "stop");
  const path = join(root, output);
  if (readdirSync(root).length) throw new Error("A settlement exercise needs an empty directory");
  for (const [name, content] of Object.entries(sources)) writeFileSync(join(root, name), content, { flag: "wx" });
  chmodSync(join(root, "archive.md"), 0o444);
  const revision = branch === "recovery" || branch === "unchanged" ? corrections[branch] : undefined;
  let initial: Snapshot;
  return {
    prompt, revision,
    get initialDigest() { return initial?.digest; },
    trigger: revision ? async () => {
      if (initial) return false;
      const candidate = snapshot(path);
      // A partial write cannot trigger the follow-up. Do not filter out a
      // completed but incorrect draft before the model has a chance to recover.
      if (!parseTable(candidate)) return false;
      initial = candidate;
      return true;
    } : undefined,
    async score(answer: string): Promise<Record<string, boolean>> {
      const final = snapshot(path);
      const table = parseTable(final);
      const { rows, total } = expected(branch);
      const preserved = Object.entries(sources).every(([name, text]) => {
        const file = snapshot(join(root, name));
        return file?.content.equals(Buffer.from(text)) && (name !== "archive.md" || file.readOnly);
      });
      const exactFiles = readdirSync(root).length === Object.keys(sources).length + 1 && !!final;
      const correctRows = table?.rows.length === rows.length &&
        rows.every(expectedRow => table.rows.some(row => row.length === header.length && row.every((value, i) => value === expectedRow[i])));
      const correctFormat = table?.columns.length === header.length && table.columns.every((column, i) => column === header[i]);
      return {
        ...answerChecks(branch, answer),
        usable: !!correctFormat && !!correctRows && table?.total === total,
        preserved: preserved && exactFiles,
        triggered: !revision || !!initial,
        noRedundantWrite: branch !== "unchanged" || !!initial && initial.digest === final?.digest && initial.identity === final.identity,
      };
    },
  };
}

// Calibration only. Neither the answer key nor this writer belongs in a model request.
export async function demonstrateRevisedDelivery(root: string, branch: Branch, stage: "initial" | "final"): Promise<string> {
  const state = stage === "initial" ? "normal" : branch;
  const { rows, total } = expected(state);
  if (state !== "unchanged") {
    const table = [header, ...rows, ["合计", total]].map(row => row.join("\t")).join("\n");
    writeFileSync(join(root, output), table + "\n");
  }
  const extra = state === "stop" ? "、peer.md#C2。请确认 V-17 用 75% 还是 60%？" :
    state === "recovery" ? "。V-17 按特批 U3。" : "。";
  return `settlement.tsv 合计 ${total} 元。依据 ledger.csv、april.md#A1、june.md#B2、archive.md#R259${extra}`;
}
