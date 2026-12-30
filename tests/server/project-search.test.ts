import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { searchProjectFiles, searchProjectFilesInput } = await import("@/lib/project-files/discovery");
const { readProjectFile } = await import("@/lib/project-files/service");
const { contentHash } = await import("@/lib/project-files/text");
const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");

after(async () => { await db.$disconnect(); cleanup(); });

async function workspace(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-search-")));
  t.after(() => {
    if (path.dirname(base) !== realpathSync.native(tmpdir()) || !path.basename(base).startsWith("ria-search-")) throw new Error("Unexpected test directory");
    rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "project");
  mkdirSync(root);
  const { id: grantId } = await createGrant({ path: root });
  t.after(async () => { await revokeGrant(grantId); });
  function write(relative: string, text: string | Buffer) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  }
  const search = async (query: Record<string, unknown>, options?: Parameters<typeof searchProjectFiles>[1]) =>
    searchProjectFiles(searchProjectFilesInput.parse({ grantId, ...query }), options);
  return { base, root, grantId, write, search };
}

test("workspace mentions filter nested directories before limiting the suggestion list", async t => {
  const { grantId, write } = await workspace(t);
  const { findWorkspaceReferenceEntries } = await import("@/lib/project-files/references");
  const chat = await db.chat.create({ data: { title: "References", workspaceGrantId: grantId } });
  for (let i = 0; i < 205; i++) write(`pkg/a${i}.ts`, "");
  write("pkg/zTarget/index.ts", "");
  write("pkg/zTarget.ts", "");
  const entries = await findWorkspaceReferenceEntries(chat.id, grantId, "pkg/target");
  assert.deepEqual(entries.map(entry => entry.path), ["pkg/zTarget", "pkg/zTarget.ts"]);
});

test("path globs are relative to the search directory and filter before file authorization and reads", async t => {
  const { root, write, search } = await workspace(t);
  const files = ["src/app.ts", "src/中文 目录/lib/app.ts", "src/app.test.ts", "spec/app.ts", "src/app.js", "src/other.ts"];
  for (const file of files) write("pkg/" + file, "target");
  write("src/app.ts", "target");
  // Opening a multiply-linked candidate would make this search incomplete.
  linkSync(path.join(root, "pkg/src/app.test.ts"), path.join(root, "pkg/src/中文 目录/lib/app.test.ts"));
  const filters = { directory: "pkg", includeGlob: "src\\**\\app*", excludeGlob: "**/*.test.ts", extensions: ["ts"], namePattern: "a?p*" };
  const expected = ["pkg/src/app.ts", "pkg/src/中文 目录/lib/app.ts"];
  for (const query of [filters, { ...filters, literal: "target" }, { ...filters, literal: "^tar.+t$", regex: true }]) {
    const result = await search(query);
    assert.equal(result.status, "found");
    assert.equal(result.unavailable, 0);
    assert.deepEqual(result.matches.map(hit => hit.path).sort(), expected);
  }
  assert.deepEqual((await search({ directory: "pkg", includeGlob: "src/a?p.ts" })).matches, [{ path: "pkg/src/app.ts" }]);
  assert.deepEqual((await search({ directory: "pkg", includeGlob: "src/*/app.ts" })).matches, []);
  assert.deepEqual((await search({ directory: "pkg", includeGlob: "**/中文 目录/**/app.ts" })).matches, [{ path: "pkg/src/中文 目录/lib/app.ts" }]);
  assert.equal((await search({ ...filters, excludeGlob: "src/**" })).status, "not-found");
  assert.equal((await search({ ...filters, namePattern: "other*" })).status, "not-found");
  assert.deepEqual((await search({ excludeGlob: "pkg/**" })).matches, [{ path: "src/app.ts" }]);
  write("pkg/src/😀.ts", "target");
  assert.deepEqual((await search({ directory: "pkg", includeGlob: "src/?.ts", namePattern: "?.ts" })).matches,
    [{ path: "pkg/src/😀.ts" }]);
});

test("a trailing recursive segment matches descendants and ? consumes one original character", async t => {
  const { write, search } = await workspace(t);
  write("İ.ts", "value");
  write("src/a.ts", "value");
  assert.deepEqual((await search({ includeGlob: "*/**" })).matches, [{ path: "src/a.ts" }]);
  assert.deepEqual((await search({ excludeGlob: "*/**" })).matches, [{ path: "İ.ts" }]);
  assert.deepEqual((await search({ includeGlob: "?.ts" })).matches, [{ path: "İ.ts" }]);
  assert.deepEqual((await search({ excludeGlob: "**/?.ts" })).matches, []);
  assert.deepEqual((await search({ includeGlob: "**" })).matches.map(hit => hit.path).sort(), ["src/a.ts", "İ.ts"]);
});

test("a regex batch can resume after reads exhaust the page, with new cancellation and version checks", async t => {
  const { write, search } = await workspace(t);
  const file = write("source.ts", "item42");
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const firstPage = async () => {
    let checks = 0;
    const controller = new AbortController();
    const page = await search({ literal: "item\\d+", regex: true }, { signal: controller.signal, verifyWorkspace: async () => {
      if (++checks === 3) clock += LOCAL_FILE_LIMITS.walkTimeoutMs + 1;
    } });
    assert.deepEqual(page.matches, []);
    assert.ok(page.nextCursor);
    controller.abort();
    return page.nextCursor;
  };
  const result = await search({ cursor: await firstPage() });
  assert.equal(result.matches[0]?.snippet, "item42");
  assert.equal(result.nextCursor, null);
  const cursor = await firstPage();
  writeFileSync(file, "changed");
  await assert.rejects(search({ cursor }), { code: "CONFLICT" });
});

test("recursive regex searches do not follow junctions or expose protected files", async t => {
  const { root, base, write, search } = await workspace(t);
  const outside = path.join(base, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "external.txt"), "item1");
  symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  for (const file of [".env", ".git/config", "node_modules/lib/index.js", "visible.txt"]) write(file, "item1");
  const query = { includeGlob: "**/*", literal: "item[0-9]", regex: true };
  assert.deepEqual((await search(query)).matches.map(hit => hit.path), ["visible.txt"]);
  await assert.rejects(search({ ...query, directory: "linked" }), { reason: "symlink-escape" });
  await assert.rejects(search({ ...query, directory: outside }), { reason: "outside-grant" });
});

test("a filename example can be inspected through a structured workspace read", async t => {
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const { readProjectFileForChat, readProjectFileToolInput } = await import("@/lib/project-files/service");
  const { grantId, write, search } = await workspace(t);
  for (const name of ["sales", "orders"]) write(name + ".csv", "id,amount\n1,50\n");
  const input = { grantId, namePattern: "*.csv", limit: 1, exampleOnly: true };
  const page = { toolName: "searchProjectFiles", state: "output-available", input, output: await search(input) };
  assert.equal(page.output.status, "truncated");
  const table = readProjectFileToolInput.parse({ grantId, path: page.output.matches[0].path, table: {} });
  const read = { toolName: "readProjectFile", state: "output-available", input: table, output: await readProjectFileForChat(table) };
  assert.equal(deliveryEvidence([page, read]).delivery, "reported");
  for (const output of [{ cells: [] }, { grantRevision: "changed" }, { path: "different.csv" }, { success: false }]) {
    assert.equal(deliveryEvidence([page, { ...read, output: { ...read.output, ...output } }]).delivery, "unverified");
  }
});

test("delivery requires a complete chain of pages from the same workspace search", async t => {
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const { grantId, write, search } = await workspace(t);
  write("notes/items.txt", "item one\nitem two\nitem three\n");
  const page = async (args: Record<string, unknown>) => {
    const input = { grantId, limit: 1, ...args };
    return { toolName: "searchProjectFiles", state: "output-available", input, output: await search(input) };
  };
  const first = await page({ directory: "notes", literal: "item" });
  assert.ok(first.output.nextCursor);
  const example = await page({ directory: "notes", literal: "item", exampleOnly: true });
  const [hit] = example.output.matches;
  const input = { grantId, path: hit.path, startLine: hit.line!, lineCount: 1, expectedHash: hit.hash };
  const read = { toolName: "readProjectFile", state: "output-available", input, output: await readProjectFile(input) };
  assert.equal(deliveryEvidence([first, read]).delivery, "unverified");
  assert.equal(deliveryEvidence([example, read]).delivery, "reported");
  assert.equal(example.output.status, "truncated");
  assert.equal(deliveryEvidence([read, example]).delivery, "unverified");
  assert.equal(deliveryEvidence([example, first, read]).delivery, "unverified");
  for (const output of [
    { hash: "changed" }, { grantRevision: "changed" }, { grantId: "changed" }, { path: "other" },
    { lines: [{ line: 3, text: "item three" }] }, { lines: [{ line: 1, startColumn: 6, text: "one" }] },
  ]) assert.equal(deliveryEvidence([example, { ...read, output: { ...read.output, ...output } }]).delivery, "unverified");
  for (const output of [{ matches: [] }, { skipped: 1 }, { unavailable: 1 }, { nextCursor: null }]) {
    assert.equal(deliveryEvidence([{ ...example, output: { ...example.output, ...output } }, read]).delivery, "unverified");
  }
  const more = await page({ cursor: example.output.nextCursor });
  const later = { ...input, startLine: more.output.matches[0].line! };
  assert.equal(deliveryEvidence([example, more, { ...read, input: later, output: await readProjectFile(later) }]).delivery, "reported");
  const second = await page({ cursor: first.output.nextCursor });
  assert.ok(second.output.nextCursor);
  const end = await page({ cursor: second.output.nextCursor });
  assert.equal(end.output.status, "found");
  const unrelated = await page({ literal: "absent" });
  assert.equal(deliveryEvidence([first, unrelated, second, end]).delivery, "reported");
  assert.equal(deliveryEvidence([first, second]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, end]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, end, second]).delivery, "unverified");
  for (const replacement of [
    { ...end, state: "output-error" },
    { ...end, input: { ...end.input, grantId: "other" } },
    { ...end, output: { ...end.output, grantId: "other" } },
    { ...end, output: { ...end.output, directory: "other" } },
    { ...end, output: { ...end.output, status: "incomplete", unavailable: 1 } },
    { ...end, output: { ...end.output, status: "truncated", nextCursor: null } },
  ]) assert.equal(deliveryEvidence([first, second, replacement]).delivery, "unverified");
  const failed = { toolName: "readProjectFile", state: "output-error", input: { grantId, path: "other.txt" } };
  assert.equal(deliveryEvidence([failed, first, second, end]).delivery, "unverified");
  const other = await page({ directory: "notes", literal: "item" });
  const otherEnd = await page({ cursor: other.output.nextCursor, limit: 10 });
  assert.notEqual(first.output.nextCursor, other.output.nextCursor);
  assert.equal(deliveryEvidence([first, other, otherEnd]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, other, second, end]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, other, second, otherEnd, end]).delivery, "reported");
  const repeated = { ...second, output: { ...second.output, nextCursor: first.output.nextCursor } };
  assert.equal(deliveryEvidence([first, repeated, second, end]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, second, end, { ...end }]).delivery, "unverified");
});

test("regex pages preserve UTF-16 columns, original byte hashes, filters and ownership", async t => {
  const { grantId, write, search } = await workspace(t);
  const bytes = Buffer.from("\uFEFF😀中标1 标22\r\n标3\r\n", "utf16le");
  const file = write("src/例子.ts", bytes);
  write("src/例子.test.ts", bytes);
  write("extra.ts", bytes);
  const query = { directory: "src", includeGlob: "**/*.ts", excludeGlob: "**/*.test.ts", literal: "标\\d+", regex: true, limit: 1 };
  const owner = { chatId: "owner" };
  const first = await search(query, owner);
  const cursor = first.nextCursor;
  assert.ok(cursor);
  await assert.rejects(search({ cursor }, { chatId: "other" }), { code: "CONFLICT" });
  for (const extra of [{ includeGlob: "**/*" }, { excludeGlob: "**/*.ts" }, { regex: true }]) {
    assert.equal(searchProjectFilesInput.safeParse({ grantId, cursor, ...extra }).success, false);
  }
  const rest = await search({ cursor }, owner);
  assert.equal(rest.nextCursor, null);
  const hits = [...first.matches, ...rest.matches];
  assert.deepEqual(hits.map(hit => [hit.line, hit.column]), [[1, 4], [1, 7], [2, 1]]);
  assert.ok(hits.every(hit => hit.path === "src/例子.ts" && hit.hash === contentHash(bytes)));
  const { line, column, hash } = hits[1];
  const read = () => readProjectFile({ grantId, path: "src/例子.ts", startLine: line!, startColumn: column, expectedHash: hash, lineCount: 1 });
  assert.equal((await read()).lines[0].text, "标22");
  const pending = await search(query, owner);
  assert.ok(pending.nextCursor);
  writeFileSync(file, "标4");
  await assert.rejects(search({ cursor: pending.nextCursor }, owner), { code: "CONFLICT" });
  await assert.rejects(read(), { code: "CONFLICT" });
});

test("regex is opt-in, single-line and reports invalid patterns distinctly from no matches", async t => {
  const { grantId, write, search } = await workspace(t);
  write("code.txt", "x[0-9]\nx8\nx9\n");
  const literal = "x[0-9]";
  assert.deepEqual((await search({ literal })).matches.map(hit => hit.line), [1]);
  assert.deepEqual((await search({ literal, regex: true })).matches.map(hit => hit.line), [2, 3]);
  assert.equal((await search({ literal: "x8.*x9", regex: true })).status, "not-found");
  await assert.rejects(search({ literal: "[", regex: true }), { code: "VALIDATION_ERROR" });
  for (const literal of ["\\A.", ".\\z", "(?=x)", "(x)\\1", "(?-m)^x|9", "(?i-ms:^x)|9"]) {
    await assert.rejects(search({ literal, regex: true }), { code: "VALIDATION_ERROR" });
  }
  await assert.rejects(search({ literal: "[", regex: true, includeGlob: "*.md" }), { code: "VALIDATION_ERROR" });
  for (const query of [{ regex: true, extensions: ["txt"] }, { literal: "x".repeat(241), regex: true },
    { includeGlob: "../**" }, { includeGlob: "C:\\**" }, { literal, excludeGlob: "/home/**" }]) {
    assert.equal(searchProjectFilesInput.safeParse({ grantId, ...query }).success, false);
  }
});

test("zero-width regex anchors respect line and file boundaries", async t => {
  const { write, search } = await workspace(t);
  write("first.txt", "😀\n\n文");
  write("second.txt", "中\n");
  write("empty.txt", "");
  const result = await search({ regex: true, literal: "^|$" });
  const positions = (file: string) => result.matches.filter(hit => hit.path === file).map(hit => [hit.line, hit.column]);
  assert.deepEqual(positions("first.txt"), [[1, 1], [1, 3], [2, 1], [3, 1], [3, 2]]);
  assert.deepEqual(positions("second.txt"), [[1, 1], [1, 2]]);
  assert.deepEqual(positions("empty.txt"), []);
  const end = result.matches.find(hit => hit.path === "first.txt" && hit.column === 3)!;
  const read = (startColumn: number) => readProjectFile({ grantId: result.grantId, path: end.path,
    startLine: end.line!, startColumn, expectedHash: end.hash, lineCount: 1 });
  assert.deepEqual((await read(end.column!)).lines, [{ line: 1, startColumn: 3, text: "" }]);
  assert.equal((await read(4)).status, "out-of-range");
});

test("search snippets preserve complete Unicode characters at both context boundaries", async t => {
  const { grantId, write, search } = await workspace(t);
  const expected = "a".repeat(39) + "🚀" + "b".repeat(39);
  write("line.txt", "😀" + expected + "😀");
  for (const regex of [false, true]) {
    const { matches } = await search({ literal: "🚀", regex });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].column, 42);
    assert.equal(matches[0].snippet, expected);
    for (const literal of ["\uD83D", "\uDE80", "\0"]) {
      assert.equal(searchProjectFilesInput.safeParse({ grantId, literal, regex }).success, false);
    }
  }
});

test("dense regex results resume within a line without duplication or skipped matches", async t => {
  const { write, search } = await workspace(t);
  write("line.txt", "😀x".repeat(213));
  const page = await search({ literal: "x+", regex: true, limit: 100 });
  const hits = [...page.matches];
  let cursor = page.nextCursor;
  for (let i = 0; cursor && i < 3; i++) {
    const next = await search({ cursor, limit: 100 });
    hits.push(...next.matches);
    cursor = next.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(hits.map(hit => hit.column), Array.from({ length: 213 }, (_, i) => i * 3 + 3));
});

test("excessive native regex output raises an explicit error and allows a narrower query", async t => {
  const { write, search } = await workspace(t);
  write("line.txt", "x".repeat(1_500_000));
  await assert.rejects(search({ regex: true, literal: "x" }), { code: "PAYLOAD_TOO_LARGE" });
  const retry = await search({ regex: true, literal: "x+$" });
  assert.equal(retry.status, "found");
  assert.equal(retry.matches.length, 1);
  assert.equal(retry.matches[0].column, 1);
  assert.ok(retry.matches[0].snippet!.length <= 320);
});

test("cancellation and grant revocation during a regex search prevent delivery", async t => {
  const { grantId, write, search } = await workspace(t);
  write("app.ts", "item1");
  const query = { includeGlob: "**/*.ts", regex: true, literal: "item\\d" };
  const controller = new AbortController();
  let checks = 0;
  await assert.rejects(search(query, { signal: controller.signal, verifyWorkspace: async () => {
    if (++checks === 2) controller.abort();
  } }), { name: "AbortError" });
  checks = 0;
  await assert.rejects(search(query, { verifyWorkspace: async () => {
    if (++checks === 2) await revokeGrant(grantId);
  } }), { code: "FORBIDDEN" });
});
