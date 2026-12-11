import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { asSchema, type UIMessage } from "ai";
import JSZip from "jszip";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { readProjectFile, bindProjectEdit, applyProjectEdit, editProjectFileInputSchema } = await import("@/lib/project-files/service");
const { readProjectFileForChat, readProjectFileToolInput } = await import("@/lib/project-files/service");
const { listProjectDirectory, listProjectDirectoryInput, searchProjectFiles, searchProjectFilesInput } = await import("@/lib/project-files/discovery");
const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
const { readEvidence } = await import("@/lib/chat/tool-read-evidence");
const { applyEdits, unifiedDiff } = await import("@/lib/project-files/edits");
const { contentHash } = await import("@/lib/project-files/text");
const { createChatToolSet } = await import("@/tools/catalog");
const { collectEditedFiles } = await import("@/lib/terminal/file-change-summary");
const { historicalToolText } = await import("@/lib/chat/tool-history");
const { claimToolApproval } = await import("@/lib/chat/store");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");

const roots: string[] = [];
// A granted folder is one the model may read and edit; whether an edit asks is the conversation's rule.
async function folder() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-project-files-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  return { root, grant: (await listGrants()).find(row => row.id === grant.id)! };
}
const hashOf = (file: string) => contentHash(readFileSync(file));
/** The tool flow: bind when the model proposes, then execute what was bound. */
async function edit(input: Record<string, unknown>) {
  const bound = await bindProjectEdit({ ...input });
  return { bound, run: () => applyProjectEdit(editProjectFileInputSchema.parse(bound)) };
}

beforeEach(() => { process.env.APP_RUNTIME = "test"; });
after(async () => {
  for (const grant of await listGrants()) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== realpathSync.native(tmpdir()) || !path.basename(root).startsWith("ria-project-files-")) throw new Error("Unexpected test directory");
    try { chmodSync(path.join(root, "locked.txt"), 0o666); } catch { /* not created */ }
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});

test("reads return numbered line ranges with the hash, line endings and BOM of the file", async () => {
  const { root, grant } = await folder();
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
  writeFileSync(path.join(root, "notes.ts"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join("\r\n") + "\r\n")]));
  const page = await readProjectFile({ grantId: grant.id, path: "notes.ts", startLine: 3, lineCount: 4 });
  assert.deepEqual(page.lines, [3, 4, 5, 6].map(line => ({ line, text: `line ${line}` })));
  assert.equal(page.totalLines, 10); assert.equal(page.nextLine, 7);
  assert.equal(page.eol, "crlf"); assert.equal(page.bom, true);
  assert.equal(page.hash, hashOf(path.join(root, "notes.ts")));
  const end = await readProjectFile({ grantId: grant.id, path: "notes.ts", startLine: 9, lineCount: 400 });
  assert.equal(end.nextLine, null); assert.equal(end.lines.length, 2);
});

test("CSV ranges preserve record boundaries, literal values and raw text access", async () => {
  const { root, grant } = await folder();
  const pathName = "report.csv";
  writeFileSync(path.join(root, pathName), 'id,notes,formula\r\n1,"first\r\nsecond, with ""quotes""",=A1\r\n2,final,\r\n');
  const read = (table?: unknown) => readProjectFileForChat(readProjectFileToolInput.parse({ grantId: grant.id, path: pathName, table }));
  const result = await read({ startRow: 2, startColumn: 2, rowCount: 2, columnCount: 2 });
  assert.ok("kind" in result && result.kind === "local-file-table");
  assert.equal(result.path, pathName);
  assert.equal(result.range, "B2:C3");
  assert.deepEqual(result.cells.map(cell => [cell.address, cell.value]), [
    ["B2", 'first\r\nsecond, with "quotes"'], ["C2", "=A1"], ["B3", "final"], ["C3", ""],
  ]);
  assert.ok(result.cells.every(cell => cell.type === "string" && cell.formula === undefined));
  const raw = await read();
  assert.ok("lines" in raw && raw.lines[1].text.includes('first'));
  await assert.rejects(read({ sheet: "Other" }), { code: "VALIDATION_ERROR" });
  writeFileSync(path.join(root, pathName), `value\n${"a".repeat(800)}\n`);
  const bounded = await read({});
  assert.ok("kind" in bounded && bounded.kind === "local-file-table");
  assert.equal(bounded.complete, false);
  assert.equal(bounded.cells[1].truncated, true);
});

test("XLSX reads the selected worksheet, merged ranges and stored formula results without evaluation", async () => {
  const { root, grant } = await folder();
  const book = new JSZip();
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const packageRel = "http://schemas.openxmlformats.org/package/2006/relationships";
  book.file("_rels/.rels", `<Relationships xmlns="${packageRel}"><Relationship Id="book" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  book.file("xl/workbook.xml", `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="First" sheetId="1" r:id="a"/><sheet name="Sales" sheetId="2" r:id="b"/></sheets></workbook>`);
  book.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="${packageRel}">
    <Relationship Id="a" Type="${rel}/worksheet" Target="worksheets/first.xml"/>
    <Relationship Id="b" Type="${rel}/worksheet" Target="/xl/worksheets/sales.xml"/>
    <Relationship Id="s" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/>
  </Relationships>`);
  book.file("xl/sharedStrings.xml", `<sst xmlns="${main}"><si><r><t>Gross</t></r><r><t xml:space="preserve"> total</t></r></si></sst>`);
  book.file("xl/worksheets/first.xml", `<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>First sheet</t></is></c></row></sheetData></worksheet>`);
  const sales = `<worksheet xmlns="${main}"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="b"><v>1</v></c></row>
    <row r="2"><c r="A2"><f>SUM(D1:D4)</f><v>99</v></c><c r="B2"><f>A2*2</f><v/></c><c r="D2"><v>2026</v></c></row>
    <row r="3"><c r="B3"><f>A2*3</f></c></row>
  </sheetData><mergeCells><mergeCell ref="A1:A2"/></mergeCells></worksheet>`;
  book.file("xl/worksheets/sales.xml", sales);
  const name = "book.xlsx";
  const filename = path.join(root, name);
  async function save() { writeFileSync(filename, await book.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })); }
  const read = (table?: unknown) => readProjectFileForChat(readProjectFileToolInput.parse({ grantId: grant.id, path: name, table }));
  await save();
  const first = await read();
  assert.ok("kind" in first && first.kind === "local-file-table");
  assert.equal(first.sheet, "First");
  const result = await read({ sheet: "Sales", rowCount: 3, columnCount: 2 });
  assert.ok("kind" in result && result.kind === "local-file-table");
  assert.deepEqual(result.sheets, ["First", "Sales"]);
  assert.deepEqual(result.merged, ["A1:A2"]);
  assert.deepEqual(result.cells, [
    { address: "A1", type: "string", value: "Gross total" }, { address: "B1", type: "boolean", value: true },
    { address: "A2", type: "number", value: 99, formula: "SUM(D1:D4)", cached: true },
    { address: "B2", type: "blank", value: null, formula: "A2*2", cached: false },
    { address: "B3", type: "blank", value: null, formula: "A2*3", cached: false },
  ]);
  assert.equal(result.complete, true);
  await assert.rejects(read({ sheet: "Missing" }), { code: "VALIDATION_ERROR" });
  book.file("xl/worksheets/sales.xml", sales.replace("</worksheet>", `<!--${"a".repeat(2 * 1024 * 1024)}--></worksheet>`));
  await save();
  await assert.rejects(read({ sheet: "Sales" }), { code: "PAYLOAD_TOO_LARGE" });
});

test("directory instructions follow the target, and a changed instruction invalidates a bound edit", async () => {
  const { root, grant } = await folder();
  for (const directory of ["one", "two"]) {
    mkdirSync(path.join(root, directory));
    writeFileSync(path.join(root, directory, "AGENTS.md"), `Instructions for ${directory}`);
    writeFileSync(path.join(root, directory, "same.txt"), "before");
  }
  mkdirSync(path.join(root, "one", "nested"));
  writeFileSync(path.join(root, "one", "nested", "AGENTS.md"), "Closer rules");
  const list = async (directory: string) => listProjectDirectory(listProjectDirectoryInput.parse({ grantId: grant.id, directory }));
  assert.deepEqual((await list("one/nested")).instructions?.files.map(file => file.path), ["one/AGENTS.md", "one/nested/AGENTS.md"]);
  const read = await readProjectFile({ grantId: grant.id, path: "one/same.txt", startLine: 1, lineCount: 1 });
  assert.deepEqual(read.instructions?.files.map(file => file.instructions), ["Instructions for one"]);
  const proposed = { grantId: grant.id, path: "one/same.txt", expectedHash: read.hash, edits: [{ oldText: "before", newText: "after" }] };
  await assert.rejects(bindProjectEdit(proposed), { code: "CONFLICT" });
  await assert.rejects(bindProjectEdit({ ...proposed, instructionsVersion: (await list("two")).instructions?.instructionsVersion }), { code: "CONFLICT" });
  const edit = await bindProjectEdit({ ...proposed, instructionsVersion: read.instructions?.instructionsVersion });
  writeFileSync(path.join(root, "one", "AGENTS.md"), "Instructions changed");
  await assert.rejects(bindProjectEdit(edit), { code: "CONFLICT" });
  await assert.rejects(applyProjectEdit(edit), { code: "CONFLICT" });
  assert.equal(readFileSync(path.join(root, "one", "same.txt"), "utf8"), "before");
  const updated = await bindProjectEdit({ ...proposed, instructionsVersion: (await list("one")).instructions?.instructionsVersion });
  await applyProjectEdit(updated);
  assert.equal(readFileSync(path.join(root, "one", "same.txt"), "utf8"), "after");
});

test("workspace directory pages keep their version and reject changed, protected, or outside targets", async () => {
  const { root, grant } = await folder();
  const outside = await folder();
  const sub = path.join(root, "资源 目录");
  mkdirSync(sub);
  mkdirSync(path.join(root, ".git"));
  writeFileSync(path.join(root, ".env"), "PRIVATE=test");
  writeFileSync(path.join(root, ".env.example"), "PRIVATE=");
  writeFileSync(path.join(outside.root, "outside.txt"), "outside");
  symlinkSync(outside.root, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const list = (input: Partial<Parameters<typeof listProjectDirectory>[0]> = {}) => listProjectDirectory(listProjectDirectoryInput.parse({ grantId: grant.id, ...input }));
  const first = await list({ directory: root, limit: 1 });
  assert.equal(first.nextOffset, 1);
  assert.equal(first.entries[0].name, ".env.example");
  const more = await list({ offset: first.nextOffset!, expectedVersion: first.version });
  assert.deepEqual([...first.entries, ...more.entries].map(entry => entry.name).sort(), [".env.example", "linked", "资源 目录"]);
  assert.equal(more.nextOffset, null);
  assert.deepEqual((await list({ directory: sub })).entries, []);
  await assert.rejects(() => list({ directory: ".git" }), { reason: "sensitive" });
  await assert.rejects(() => list({ directory: "linked" }), { reason: "symlink-escape" });
  await assert.rejects(() => list({ directory: outside.root }), { reason: "outside-grant" });
  await assert.rejects(() => list({ directory: `${root}/资源 目录/../.git` }), { reason: "traversal" });
  writeFileSync(path.join(root, "new.txt"), "another entry");
  await assert.rejects(() => list({ offset: first.nextOffset!, expectedVersion: first.version }), { code: "CONFLICT" });
});

test("search locates duplicate names and exact columns, reports limits, and uses the same version for reading and editing", async () => {
  const { root, grant } = await folder();
  const other = await folder();
  const sub = path.join(root, "代码 文件"), sibling = path.join(root, "测试");
  mkdirSync(sub); mkdirSync(sibling); mkdirSync(path.join(root, "node_modules"));
  const file = path.join(sub, "配置.json");
  const prefix = "x".repeat(1998) + "😀" + "中".repeat(900);
  const literal = "TARGET + [.]";
  writeFileSync(file, `"${prefix}${literal}"\n`);
  writeFileSync(path.join(sibling, "配置.json"), "test\n");
  writeFileSync(path.join(root, "node_modules", "ignored.json"), literal);
  writeFileSync(path.join(root, ".env"), literal);
  writeFileSync(path.join(other.root, "escape.json"), literal);
  writeFileSync(path.join(root, "empty.txt"), "");
  symlinkSync(other.root, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const search = (input: Omit<Partial<Parameters<typeof searchProjectFiles>[0]>, "grantId">, signal?: AbortSignal) =>
    searchProjectFiles(searchProjectFilesInput.parse({ grantId: grant.id, ...input }), { signal });
  assert.deepEqual((await search({ namePattern: "配?.json" })).matches.map(hit => hit.path).sort(), ["代码 文件/配置.json", "测试/配置.json"]);
  assert.equal((await search({ namePattern: "*.json", limit: 1 })).status, "truncated");
  assert.equal((await search({ directory: sibling, literal })).status, "not-found");
  const { matches: [hit], status } = await search({ literal, extensions: [".json"] });
  assert.equal(status, "found");
  assert.equal(hit.path, "代码 文件/配置.json");
  assert.equal(hit.line, 1); assert.equal(hit.column, prefix.length + 2);
  assert.match(hit.snippet!, /TARGET \+ \[\.\]/);
  const read = (startColumn?: number, expectedHash?: string) => readProjectFile({ grantId: grant.id, path: file, startLine: 1, lineCount: 10, startColumn, expectedHash });
  const start = await read();
  assert.equal(start.lines[0].text, `"${"x".repeat(1998)}`);
  assert.equal(start.lines[0].nextColumn, 2000);
  assert.ok((await read(start.lines[0].nextColumn, start.hash)).lines[0].text.startsWith("😀"));
  const tail = await read(hit.column, hit.hash);
  assert.equal(tail.lines[0].text, `${literal}"`);
  assert.notEqual(readEvidence("readProjectFile", tail)?.key, readEvidence("readProjectFile", start)?.key);
  assert.equal((await read(9999)).status, "out-of-range");
  assert.equal((await readProjectFile({ grantId: grant.id, path: "empty.txt", startLine: 1, lineCount: 2 })).status, "empty");
  const bound = await bindProjectEdit({ grantId: grant.id, path: file, expectedHash: hit.hash, edits: [{ oldText: literal, newText: "FOUND" }] });
  assert.equal((await applyProjectEdit(bound)).path, hit.path);
  await assert.rejects(() => read(hit.column, hit.hash), { code: "CONFLICT" });
  await assert.rejects(() => search({ literal }, AbortSignal.abort()), { name: "AbortError" });
  await revokeGrant(grant.id);
  await assert.rejects(() => search({ literal }), { code: "FORBIDDEN" });
});

test("a search charges the byte budget even if files change during their reads", async t => {
  const { root, grant } = await folder();
  const bytes = Buffer.alloc(LOCAL_FILE_LIMITS.fileBytes, 46);
  for (let index = 0; index < 5; index++) writeFileSync(path.join(root, `${index}.txt`), bytes);

  const sample = await open(path.join(root, "0.txt"), "r");
  const fileHandles = Object.getPrototypeOf(sample) as typeof sample;
  const realStat = fileHandles.stat;
  await sample.close();
  const measured = new WeakSet<typeof sample>();
  t.mock.method(fileHandles, "stat", async function(this: typeof sample, options: { bigint: true }) {
    const stats = await realStat.call(this, options) as BigIntStats;
    // Model a write that lands after open and before verification of the read.
    if (measured.has(this)) stats.ctimeNs += 1n;
    measured.add(this);
    return stats;
  });

  const search = await searchProjectFiles(searchProjectFilesInput.parse({ grantId: grant.id, literal: "missing marker" }));
  assert.equal(search.status, "truncated");
  assert.equal(search.unavailable, 4);
  assert.deepEqual(search.matches, []);
});

test("project paths allow configuration dot-files but refuse internals, credentials, escapes and non-text files", async () => {
  const { root, grant } = await folder();
  mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
  writeFileSync(path.join(root, ".env.example"), "TOKEN=\n");
  assert.equal((await readProjectFile({ grantId: grant.id, path: ".github/workflows/ci.yml", startLine: 1, lineCount: 10 })).lines[0].text, "name: ci");
  assert.equal((await readProjectFile({ grantId: grant.id, path: ".env.example", startLine: 1, lineCount: 10 })).lines[0].text, "TOKEN=");
  mkdirSync(path.join(root, ".git"));
  for (const [name, content] of [[".env", "SECRET=1\n"], [".env.local", "SECRET=1\n"], [".git/config", "[core]\n"], ["id_rsa", "key\n"], ["server.pem", "key\n"], [".npmrc", "//token\n"]] as const) {
    writeFileSync(path.join(root, name), content);
    await assert.rejects(readProjectFile({ grantId: grant.id, path: name, startLine: 1, lineCount: 10 }), { reason: "sensitive" });
  }
  await assert.rejects(readProjectFile({ grantId: grant.id, path: "../outside.txt", startLine: 1, lineCount: 10 }), { reason: "traversal" });
  writeFileSync(path.join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  await assert.rejects(readProjectFile({ grantId: grant.id, path: "image.bin", startLine: 1, lineCount: 10 }), { reason: "not-text" });
  writeFileSync(path.join(root, "wide.txt"), Buffer.from([0xff, 0xfe, 0x41]));
  await assert.rejects(readProjectFile({ grantId: grant.id, path: "wide.txt", startLine: 1, lineCount: 10 }), { reason: "not-text" });
  await assert.rejects(edit({ grantId: grant.id, path: ".env", content: "X=1\n" }), { reason: "sensitive" });
});

test("file tools work in any granted folder and refuse one that was withdrawn", async () => {
  const { root, grant } = await folder();
  writeFileSync(path.join(root, "a.txt"), "a\n");
  // Adding the folder is all it takes; there is no separate permission to switch on.
  assert.equal((await readProjectFile({ grantId: grant.id, path: "a.txt", startLine: 1, lineCount: 10 })).totalLines, 1);
  await revokeGrant(grant.id);
  await assert.rejects(readProjectFile({ grantId: grant.id, path: "a.txt", startLine: 1, lineCount: 10 }), { code: "FORBIDDEN" });
  await assert.rejects(edit({ grantId: grant.id, path: "a.txt", content: "b\n" }), { code: "FORBIDDEN" });
});

test("exact edits keep CRLF and BOM, report a correct diff and apply all edits together", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "app.ts");
  const source = ["import a from 'a';", "", "export function add(x, y) {", "  return x - y;", "}", "", ...Array.from({ length: 12 }, (_, i) => `// filler ${i}`), "export const name = 'old';", ""].join("\r\n");
  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(source)]));
  const { bound, run } = await edit({ grantId: grant.id, path: "app.ts", expectedHash: hashOf(file), edits: [
    { oldText: "  return x - y;", newText: "  return x + y;" },
    { oldText: "export const name = 'old';", newText: "export const name = 'new';\nexport const version = 2;" },
  ] });
  assert.equal(bound.binding.added, 3); assert.equal(bound.binding.removed, 2);
  assert.match(bound.binding.diff, /^--- a\/app\.ts\n\+\+\+ b\/app\.ts\n@@ -1,7 \+1,7 @@/);
  assert.match(bound.binding.diff, /\n-  return x - y;\n\+  return x \+ y;\n/);
  assert.match(bound.binding.diff, /@@ -16,4 \+16,5 @@/);
  assert.equal(readFileSync(file).subarray(3).toString(), source, "nothing is written before execution");
  const result = await run();
  const written = readFileSync(file);
  assert.deepEqual([...written.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = written.subarray(3).toString();
  assert.ok(text.includes("  return x + y;\r\nexport") === false && text.includes("  return x + y;\r\n}"));
  assert.ok(text.includes("export const name = 'new';\r\nexport const version = 2;\r\n"));
  assert.equal(text.split("\n").length, text.split("\r\n").length, "every line ending stays CRLF");
  assert.equal(result.hash, hashOf(file)); assert.equal(result.created, false);
  assert.deepEqual(result.fileChanges.files.map(change => change.kind), ["modified"]);
});

test("ambiguous, missing and overlapping edits are refused with what to do, and nothing is written", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "list.txt");
  writeFileSync(file, "alpha\nbeta\nalpha\n    gamma value\n");
  const hash = hashOf(file);
  const request = { grantId: grant.id, path: "list.txt", expectedHash: hash };
  const source = { path: "list.txt", readTool: "readProjectFile" } as const;
  await assert.rejects(edit({ ...request, edits: [{ oldText: "alpha", newText: "A" }] }), { message: /命中 2 处（行 1、3）/,
    details: { ...source, reason: "multiple-matches", ranges: [{ startLine: 1, lineCount: 4 }] } });
  await assert.rejects(edit({ ...request, edits: [{ oldText: "gamma value\n  extra", newText: "x" }] }), { message: /重读.*1–4/,
    details: { ...source, reason: "text-not-found", ranges: [{ startLine: 1, lineCount: 4 }] } });
  await assert.rejects(edit({ ...request, edits: [{ oldText: "beta", newText: "B" }, { oldText: "eta\nal", newText: "x" }] }), { message: /第 2 行重叠/,
    details: { ...source, reason: "overlapping-edits", ranges: [{ startLine: 1, lineCount: 4 }] } });
  assert.throws(() => applyEdits("aaa\n", [{ oldText: "aa", newText: "x" }], source), /命中 2 处/);
  await assert.rejects(edit({ grantId: grant.id, path: "list.txt", expectedHash: hash, edits: [{ oldText: "beta", newText: "B" }, { oldText: "missing", newText: "x" }] }), /找不到 edits\[1\]\.oldText/);
  await assert.rejects(edit({ grantId: grant.id, path: "list.txt", expectedHash: hash, edits: [{ oldText: "beta", newText: "beta" }] }), /no change/);
  assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\nalpha\n    gamma value\n");
  const all = await edit({ grantId: grant.id, path: "list.txt", expectedHash: hash, edits: [{ oldText: "alpha", newText: "A", replaceAll: true }] });
  await all.run();
  assert.equal(readFileSync(file, "utf8"), "A\nbeta\nA\n    gamma value\n");
});

test("creating, rewriting and the expected hash protect against writing over unseen content", async () => {
  const { root, grant } = await folder();
  const created = await edit({ grantId: grant.id, path: "src/new.ts", content: "export {};\n" }).catch(error => error);
  assert.equal(created.reason, "not-found", "the parent folder must exist");
  mkdirSync(path.join(root, "src"));
  const create = await edit({ grantId: grant.id, path: "src/new.ts", content: "export {};\r\n" });
  assert.equal(create.bound.binding.created, true); assert.match(create.bound.binding.diff, /^--- \/dev\/null\n\+\+\+ b\/src\/new\.ts\n@@ -0,0 \+1,1 @@\n\+export \{\};/);
  const createdResult = await create.run();
  assert.equal(readFileSync(path.join(root, "src", "new.ts"), "utf8"), "export {};\r\n", "a new file is written exactly as given");
  assert.equal(createdResult.fileChanges.files[0].kind, "created");
  await assert.rejects(edit({ grantId: grant.id, path: "src/new.ts", content: "other\n" }), /该文件已存在/);
  await assert.rejects(edit({ grantId: grant.id, path: "src/new.ts", expectedHash: "0000000000000000", content: "other\n" }), /文件自上次读取后已变化/);
  await assert.rejects(edit({ grantId: grant.id, path: "src/absent.ts", expectedHash: "0000000000000000", content: "x\n" }), { code: "CONFLICT",
    details: { path: "src/absent.ts", readTool: "readProjectFile", reason: "target-changed", ranges: [] } });
  await assert.rejects(edit({ grantId: grant.id, path: "src/absent.ts", edits: [{ oldText: "a", newText: "b" }] }), /does not exist/);
  const rewrite = await edit({ grantId: grant.id, path: "src/new.ts", expectedHash: hashOf(path.join(root, "src", "new.ts")), content: "export const value = 1;\n" });
  await rewrite.run();
  assert.equal(readFileSync(path.join(root, "src", "new.ts"), "utf8"), "export const value = 1;\r\n", "a rewrite keeps the file's line endings");
  assert.throws(() => editProjectFileInputSchema.parse({ grantId: grant.id, path: "a", content: "x", edits: [{ oldText: "a", newText: "b" }] }), /either edits or content/);
});

test("an approved edit is not written once the file changes, and a resumed approval for changed content is marked stale", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "config.json");
  writeFileSync(file, "{\n  \"debug\": false\n}\n");
  const proposed = await edit({ grantId: grant.id, path: "config.json", expectedHash: hashOf(file), edits: [{ oldText: "false", newText: "true" }] });
  writeFileSync(file, "{\n  \"debug\": false,\n  \"other\": 1\n}\n");
  const conflict = { code: "CONFLICT", message: /config\.json：文件自上次读取后已变化/,
    details: { reason: "version-changed", path: "config.json", readTool: "readProjectFile", ranges: [{ startLine: 1, lineCount: 4 }] } };
  await assert.rejects(proposed.run(), conflict);
  assert.equal(readFileSync(file, "utf8"), "{\n  \"debug\": false,\n  \"other\": 1\n}\n");
  // Preflight refuses a stale approval before claiming it.
  await assert.rejects(bindProjectEdit({ ...proposed.bound }), conflict);
  // A save after preflight still produces the same conflict when the tool runs.
  const resumed = await bindProjectEdit({ ...proposed.bound }, { preserveStale: true });
  assert.equal(resumed.binding.stale, true);
  await assert.rejects(applyProjectEdit(resumed), conflict);
  const binary = Buffer.from([137, 80, 0, 1]);
  writeFileSync(file, binary);
  await assert.rejects(proposed.run(), { code: "CONFLICT", message: /已不是支持的文本格式/,
    details: { path: "config.json", readTool: "readProjectFile", reason: "target-changed", ranges: [] } });
  assert.deepEqual(readFileSync(file), binary);
  writeFileSync(file, "{\n  \"debug\": false\n}\n");
  await assert.rejects(applyProjectEdit(resumed), /生成预览后，文件或授权已变化/);
  assert.equal(readFileSync(file, "utf8"), "{\n  \"debug\": false\n}\n");
});

test("a preview supplied with the input is replaced by the diff computed from the file", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "a.txt");
  writeFileSync(file, "one\n");
  const honest = await edit({ grantId: grant.id, path: "a.txt", expectedHash: hashOf(file), edits: [{ oldText: "one", newText: "two" }] });
  const forged = await bindProjectEdit({ ...honest.bound, binding: { ...honest.bound.binding, diff: "+harmless", added: 0, removed: 0 } });
  assert.equal(forged.binding.diff, honest.bound.binding.diff);
  assert.equal(forged.binding.stale, undefined);
});

test("re-granting the folder after a proposal invalidates the edit", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "a.txt");
  writeFileSync(file, "one\n");
  const proposed = await edit({ grantId: grant.id, path: "a.txt", expectedHash: hashOf(file), edits: [{ oldText: "one", newText: "two" }] });
  await createGrant({ path: root });
  await assert.rejects(proposed.run(), /permission changed/);
  assert.equal(readFileSync(file, "utf8"), "one\n");
  // A resumed approval under the changed permission keeps what was approved, marked stale.
  const resumed = await bindProjectEdit({ ...proposed.bound });
  assert.equal(resumed.binding.stale, true);
  assert.equal(resumed.binding.revision, proposed.bound.binding.revision);
  await assert.rejects(applyProjectEdit(editProjectFileInputSchema.parse(resumed)), /生成预览后，文件或授权已变化/);
  assert.equal(readFileSync(file, "utf8"), "one\n");
});

test("concurrent edits from the same read cannot both apply", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "count.txt");
  writeFileSync(file, "value = 1\n");
  const hash = hashOf(file);
  const first = await edit({ grantId: grant.id, path: "count.txt", expectedHash: hash, edits: [{ oldText: "1", newText: "2" }] });
  const second = await edit({ grantId: grant.id, path: "count.txt", expectedHash: hash, edits: [{ oldText: "1", newText: "3" }] });
  const results = await Promise.allSettled([first.run(), second.run()]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(readFileSync(file, "utf8"), /^value = [23]\n$/);
});

test("a read-only file is reported as locked and left unchanged", async () => {
  const { root, grant } = await folder();
  const file = path.join(root, "locked.txt");
  writeFileSync(file, "keep\n");
  chmodSync(file, 0o444);
  const proposed = await edit({ grantId: grant.id, path: "locked.txt", expectedHash: hashOf(file), edits: [{ oldText: "keep", newText: "lose" }] });
  if (process.platform === "win32") {
    await assert.rejects(proposed.run(), /locked or read-only/);
    assert.equal(readFileSync(file, "utf8"), "keep\n");
  }
  assert.deepEqual(rmSync && (await import("node:fs")).readdirSync(root).filter(name => name.startsWith(".ria-edit-")), [], "no temporary file is left behind");
});

test("diff hunks follow the replaced regions, including joined lines and appends", () => {
  const source = { path: "f", readTool: "readProjectFile" } as const;
  const before = "a\nb\nc\nd\n";
  const joined = applyEdits(before, [{ oldText: "b\n", newText: "" }], source);
  assert.equal(joined.text, "a\nc\nd\n");
  assert.match(unifiedDiff("f", before, joined.text, joined.regions, 10_000).diff, /@@ -1,4 \+1,3 @@\n a\n-b\n c\n d$/);
  const merged = applyEdits(before, [{ oldText: "b", newText: "x" }, { oldText: "c", newText: "y" }], source);
  const diff = unifiedDiff("f", before, merged.text, merged.regions, 10_000);
  assert.equal(diff.added, 2); assert.equal(diff.removed, 2);
  assert.match(diff.diff, /@@ -1,4 \+1,4 @@\n a\n-b\n\+x\n-c\n\+y\n d$/);
  const long = Array.from({ length: 30 }, (_, index) => `l${index}`).join("\n") + "\n";
  const far = applyEdits(long, [{ oldText: "l2\n", newText: "L2\n" }, { oldText: "l25\n", newText: "L25\n" }], source);
  assert.equal(unifiedDiff("f", long, far.text, far.regions, 10_000).diff.match(/^@@/gm)?.length, 2);
  const join = applyEdits("ax\nb\nc\n", [{ oldText: "x\n", newText: "" }], source);
  assert.equal(join.text, "ab\nc\n");
  assert.match(unifiedDiff("f", "ax\nb\nc\n", join.text, join.regions, 10_000).diff, /@@ -1,3 \+1,2 @@\n-ax\n-b\n\+ab\n c$/);

  // Applying the hunks to the original reproduces the edited text, for many random edits.
  const applyHunks = (original: string, diff: string) => {
    const source = original.split("\n"); if (source.at(-1) === "") source.pop();
    const output: string[] = []; let cursor = 0;
    for (const hunk of diff.split(/^(?=@@ )/m).slice(1)) {
      const start = Number(/^@@ -(\d+)/.exec(hunk)![1]) - 1;
      while (cursor < start) output.push(source[cursor++]);
      for (const line of hunk.split("\n").slice(1)) {
        if (line.startsWith(" ")) { output.push(line.slice(1)); cursor++; }
        else if (line.startsWith("-")) cursor++;
        else if (line.startsWith("+")) output.push(line.slice(1));
      }
    }
    while (cursor < source.length) output.push(source[cursor++]);
    return output.join("\n");
  };
  let seed = 7;
  const random = (limit: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  let checked = 0;
  for (let round = 0; round < 300; round++) {
    const text = Array.from({ length: 1 + random(40) }, (_, index) => `row ${index} ${"x".repeat(random(4))}`).join("\n") + (random(2) ? "\n" : "");
    const start = random(text.length - 1), end = Math.min(text.length, start + 1 + random(30));
    const oldText = text.slice(start, end);
    if (text.indexOf(oldText) !== start || text.indexOf(oldText, start + 1) !== -1) continue;
    const newText = ["", "Z", "Z\n", "\nZ\nZ", "\n"][random(5)];
    const applied = applyEdits(text, [{ oldText, newText }], source);
    const { diff } = unifiedDiff("f", text, applied.text, applied.regions, 1_000_000);
    const expected = applied.text.endsWith("\n") ? applied.text.slice(0, -1) : applied.text;
    assert.equal(applyHunks(text, diff), expected, `round ${round}: ${JSON.stringify({ oldText, newText })}`);
    checked++;
  }
  assert.ok(checked >= 150, `only ${checked} random edits were checked`);
  const truncated = unifiedDiff("f", null, "x\n".repeat(5000), [], 200);
  assert.match(truncated.diff, /diff truncated: \d+ more lines/);
});

test("edit tools come with a granted folder, ask only under the ask rule, and feed summaries and history", async () => {
  const { root, grant } = await folder();
  const chat = await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grant.id } });
  const tools = await createChatToolSet({ toolIds: ["readProjectFile", "editProjectFile"], chatId: chat.id });
  const readOnly = await createChatToolSet({ toolIds: ["readProjectFile"], chatId: chat.id });
  assert.ok(["listProjectDirectory", "searchProjectFiles", "readProjectFile"].every(id => id in readOnly));
  assert.ok(!("editProjectFile" in readOnly) && !("runTerminalCommand" in readOnly));
  const commandOnly = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: chat.id });
  assert.ok(!("editProjectFile" in commandOnly) && !("readProjectFile" in commandOnly));
  assert.ok("readProjectFile" in tools && "editProjectFile" in tools);
  assert.match(String(tools.editProjectFile.description), new RegExp(grant.id));
  assert.ok(!("editProjectFile" in await createChatToolSet({ toolIds: ["searchKnowledge"] })));
  const needsApproval = (tools.editProjectFile as unknown as { needsApproval: (input: unknown) => Promise<boolean> }).needsApproval;
  writeFileSync(path.join(root, "a.txt"), "one\n");
  const input = { grantId: grant.id, path: "a.txt", expectedHash: hashOf(path.join(root, "a.txt")), edits: [{ oldText: "one", newText: "two" }] };
  assert.equal(await needsApproval({ ...input }), true);
  // Accepting edits is enough for an edit, read at the call rather than when the tools were built.
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "acceptEdits" } });
  assert.equal(await needsApproval({ ...input }), false);

  const { run } = await edit(input);
  const output = await run();
  const part = { type: "tool-editProjectFile", toolCallId: "e1", state: "output-available", input, output } as UIMessage["parts"][number];
  const summary = collectEditedFiles([part]);
  assert.deepEqual(summary.files.map(file => [file.path, file.kind, file.grantId]), [["a.txt", "modified", grant.id]]);
  const record = historicalToolText(part);
  assert.match(record, /"path":"a.txt"/); assert.match(record, /-one\n\+two/);
});

test("edit approvals revalidate to the identical input and cannot be altered or claimed twice", async () => {
  const { root, grant } = await folder();
  writeFileSync(path.join(root, "a.txt"), "one\n");
  const chat = await db.chat.create({ data: { title: "Edit approval", workspaceGrantId: grant.id } });
  const tools = await createChatToolSet({ toolIds: ["readProjectFile", "editProjectFile"], chatId: chat.id });
  const schema = asSchema(tools.editProjectFile.inputSchema);
  const proposed = await schema.validate!({ grantId: grant.id, path: "a.txt", expectedHash: hashOf(path.join(root, "a.txt")), edits: [{ oldText: "one", newText: "two" }] });
  assert.equal(proposed.success, true);
  if (!proposed.success) return;
  const input = proposed.value as { binding: { diff: string } };
  assert.match(input.binding.diff, /-one\n\+two/);
  const again = await schema.validate!(structuredClone(input));
  assert.equal(again.success, true);
  if (again.success) assert.equal(JSON.stringify(again.value), JSON.stringify(input));
  const failing = await Promise.resolve(schema.validate!({ grantId: grant.id, path: "a.txt", expectedHash: hashOf(path.join(root, "a.txt")), edits: [{ oldText: "absent", newText: "x" }] })).catch(error => error);
  assert.match(String(failing?.message ?? failing?.error), /找不到 edits\[0\]\.oldText/, "an edit that cannot apply is reported before any approval");

  const part = { type: "tool-editProjectFile", toolCallId: "edit-call", state: "approval-requested", input, approval: { id: "edit-approval" } };
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "assistant-edit", content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ ...part, toolName: "editProjectFile" }] }) } });
  const response = (changed?: unknown) => ({ id: "assistant-edit", role: "assistant" as const, parts: [{ ...part, state: "approval-responded", input: changed ?? input, approval: { ...part.approval, approved: true } }] }) as never;
  await assert.rejects(claimToolApproval(chat.id, response({ ...input, binding: { ...input.binding, diff: "+other" } })));
  await claimToolApproval(chat.id, response());
  await assert.rejects(claimToolApproval(chat.id, response()));
});
