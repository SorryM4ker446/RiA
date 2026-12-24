import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, requireActiveGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { LocalFileRefused } = await import("@/lib/local-files/limits");
const { isNetworkLocation, resolveGrant, resolveWithinGrant } = await import("@/lib/local-files/safe-path");
const grantsRoute = await import("@/app/api/directory-grants/route");
const grantIdRoute = await import("@/app/api/directory-grants/[id]/route");

let cookie: string;
const req = (path: string, method = "GET", body?: unknown) => new NextRequest(`http://localhost${path}`, {
  method,
  headers: { cookie, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const payload = async (response: Response, status = 200) => {
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
};

/** Every refusal in this suite is expected, so the reason is asserted, not the prose. */
async function refusedBy(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof LocalFileRefused, `expected a refusal, got ${String(error)}`);
    return error.reason;
  }
  assert.fail("expected the operation to be refused");
}

const temporaryDirectories: string[] = [];
function temporaryDirectory(prefix: string): string {
  const directory = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(async () => {
  globalThis.__riaRateLimitStore?.clear();
  cookie = localAccessCookie();
  await db.directoryGrant.deleteMany({});
});

after(async () => {
  await db.$disconnect();
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  cleanup();
});

test("a granted folder resolves the names inside it and nothing above it", async () => {
  const root = temporaryDirectory("ria-grant-");
  mkdirSync(path.join(root, "notes"));
  writeFileSync(path.join(root, "notes", "plan.md"), "# Plan\n");

  const grant = await createGrant({ label: "项目资料", path: root });
  assert.equal(grant.label, "项目资料");
  assert.equal(await listGrants().then((rows) => rows.length), 1);

  const found = await resolveWithinGrant({ realPath: grant.realPath }, "notes/plan.md", "read");
  assert.equal(found.relativePath, "notes/plan.md");
  assert.ok(found.isFile);
  assert.equal(realpathSync.native(found.absolutePath), realpathSync.native(path.join(root, "notes", "plan.md")));
});

test("a name cannot climb out of the grant", async () => {
  const root = temporaryDirectory("ria-grant-");
  const outside = temporaryDirectory("ria-outside-");
  writeFileSync(path.join(outside, "secret.md"), "not yours");

  const grant = await createGrant({ path: root });
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "../secret.md", "read")), "traversal");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "notes/../../escape.md", "read")), "traversal");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, outside, "read")), "traversal");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "C:\\Windows\\System32\\drivers\\etc\\hosts", "read")), "traversal");
  // Backslashes are how a Windows path is written, so they are not a way past
  // the segment check.
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "..\\..\\secret.md", "read")), "traversal");
  assert.equal(grant.revokedAt, null);
});

test("a junction inside the grant cannot redirect a read outside it", async () => {
  const root = temporaryDirectory("ria-grant-");
  const outside = temporaryDirectory("ria-outside-");
  writeFileSync(path.join(outside, "secret.md"), "not yours");
  // A junction needs no elevation on Windows, which is what makes it the
  // realistic version of this escape rather than a symlink nobody can create.
  symlinkSync(outside, path.join(root, "shortcut"), "junction");

  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "shortcut/secret.md", "read")), "symlink-escape");
});

test("hidden files, network locations and system directories are refused as categories", async () => {
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, ".env"), "SECRET=1");

  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, ".env", "read")), "hidden");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "\\\\fileserver\\share\\notes.md", "read")), "network-location");
  assert.equal(isNetworkLocation("//server/share"), true);
  assert.equal(await refusedBy(async () => resolveGrant({ label: "", path: "\\\\fileserver\\share" })), "network-location");

  const system = process.env.SystemRoot;
  if (system) {
    // Refused before anything is written down: a stored grant for `C:\Windows`
    // would be a standing permission no later check can undo.
    assert.equal(await refusedBy(async () => resolveGrant({ label: "", path: system })), "blocked-location");
  }
  assert.equal(await refusedBy(async () => resolveGrant({ label: "", path: path.parse(tmpdir()).root })), "blocked-location");
  assert.equal(await refusedBy(async () => resolveGrant({ label: "", path: path.join(homedir(), ".ssh") })), "blocked-location");
});

test("credential subtrees remain blocked when the selected path does not exist", async () => {
  for (const folder of [".ssh", ".aws", ".gnupg", ".kube", ".docker"]) {
    const missing = path.join(homedir(), folder, `missing-${randomUUID()}`);
    assert.equal(existsSync(missing), false);
    assert.equal(await refusedBy(() => resolveGrant({ label: "", path: missing })), "blocked-location");
  }
  const ordinaryMissing = path.join(temporaryDirectory("ria-missing-grant-"), "missing");
  assert.equal(await refusedBy(() => resolveGrant({ label: "", path: ordinaryMissing })), "not-found");
});

test("grant aliases are checked against the real location as well as the selected name", async () => {
  const root = temporaryDirectory("ria-grant-alias-");
  symlinkSync(homedir(), path.join(root, "profile"), "junction");
  assert.equal(await refusedBy(() => resolveGrant({ label: "", path: path.join(root, "profile") })), "blocked-location");
  const allowed = temporaryDirectory("ria-allowed-alias-");
  symlinkSync(allowed, path.join(root, "notes"), "junction");
  assert.equal((await resolveGrant({ label: "", path: path.join(root, "notes") })).realPath, realpathSync.native(allowed));
});

test("what may be read is not what may be written", async () => {
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "notes.md"), "ok");
  writeFileSync(path.join(root, "sheet.xlsx"), "binary");

  assert.equal((await resolveWithinGrant({ realPath: root }, "notes.md", "write")).relativePath, "notes.md");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "sheet.xlsx", "read")), "unsupported-format");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "notes.exe", "write")), "unsupported-format");
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "notes.pdf", "write")), "unsupported-format");
  // A name the assistant picks does not get to be executable just because the
  // extension is text.
  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "run.cmd", "write")), "unsupported-format");
});

test("a file larger than the single-read limit is refused rather than truncated silently", async () => {
  const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "large.md"), "x".repeat(LOCAL_FILE_LIMITS.fileBytes + 1));

  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: root }, "large.md", "read")), "too-large");
});

test("revoking a folder detaches its scheduled task and invalidates the task list once", async t => {
  const { onSchedulerChange } = await import("@/lib/conversations/events");
  const grant = await createGrant({ path: temporaryDirectory("ria-grant-") });
  const task = await db.scheduledJob.create({ data: { kind: "prompt", title: "folder", timeZone: "UTC", workspaceGrantId: grant.id } });
  const changes: string[] = [];
  t.after(onSchedulerChange(source => changes.push(source)));
  await revokeGrant(grant.id);
  await revokeGrant(grant.id);
  assert.deepEqual(changes, ["tasks"]);
  assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: task.id } })).workspaceGrantId, null);
});

test("revoking a grant takes effect on the very next operation", async () => {
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });
  const active = await requireActiveGrant(grant.id);
  assert.equal(active.id, grant.id);

  await revokeGrant(grant.id);
  await assert.rejects(() => requireActiveGrant(grant.id), (error: unknown) => error instanceof LocalFileRefused && error.reason === "outside-grant");
  // A withdrawn folder is removed, not kept as history.
  assert.equal(await listGrants({ includeRevoked: true }).then((rows) => rows.length), 0);
  assert.equal(await db.directoryGrant.count({ where: { id: grant.id } }), 0);

  // Revoking twice, and revoking something that is not there, both leave the
  // same state: the permission is gone.
  assert.deepEqual(await revokeGrant(grant.id), { revoked: true });
  assert.deepEqual(await revokeGrant("missing"), { revoked: true });
});

test("granting the same folder again does not stack a second permission, and a withdrawn one can be granted anew", async () => {
  const root = temporaryDirectory("ria-grant-");
  const first = await createGrant({ path: root });
  const again = await createGrant({ path: root });
  assert.equal(again.id, first.id);

  await revokeGrant(first.id);
  const granted = await createGrant({ path: root });
  assert.equal(granted.revokedAt, null);
  assert.equal(await listGrants({ includeRevoked: true }).then((rows) => rows.length), 1);
});

test("revoking also removes withdrawn records an earlier version kept", async () => {
  const kept = await db.directoryGrant.create({ data: { label: "old", path: "fixture/old", realPath: "fixture/old", revokedAt: new Date() } });
  const active = await createGrant({ path: temporaryDirectory("ria-grant-") });
  const other = await createGrant({ path: temporaryDirectory("ria-grant-") });
  await revokeGrant(active.id);
  assert.equal(await db.directoryGrant.count({ where: { id: kept.id } }), 0);
  assert.deepEqual((await listGrants({ includeRevoked: true })).map(row => row.id), [other.id]);
});

test("two grant requests for one folder arriving together leave one permission, not two", async () => {
  const root = temporaryDirectory("ria-grant-");
  const [first, second] = await Promise.all([createGrant({ path: root }), createGrant({ path: root })]);

  // Reading the table and inserting are two steps, so without a unique real path
  // both can see nothing there and both insert. Two rows means the folder shows
  // up twice and revoking one of them appears to do nothing.
  assert.equal(first.id, second.id);
  assert.equal(await listGrants({ includeRevoked: true }).then((rows) => rows.length), 1);
});

test("a folder renamed or replaced after granting is re-checked before use", async () => {
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "notes.md"), "ok");
  const grant = await createGrant({ path: root });

  const moved = temporaryDirectory("ria-moved-");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(moved, { recursive: true });
  writeFileSync(path.join(moved, "notes.md"), "ok");
  // Re-point the stored real path at a junction that leads elsewhere, which is
  // the shape of "the folder was swapped between granting and reading".
  symlinkSync(moved, root, "junction");
  writeFileSync(path.join(moved, "planted.md"), "planted");

  assert.equal(await refusedBy(async () => resolveWithinGrant({ realPath: grant.realPath }, "planted.md", "read")), "symlink-escape");
});

test("the grants endpoints grant and withdraw, and never without the local credential", async () => {
  const root = temporaryDirectory("ria-grant-");

  const created = await payload(await grantsRoute.POST(req("/api/directory-grants", "POST", { path: root })), 201);
  assert.equal(created.data.label, path.basename(root));
  const listed = await payload(await grantsRoute.GET(req("/api/directory-grants")));
  assert.equal(listed.data.length, 1);

  await payload(await grantIdRoute.DELETE(req(`/api/directory-grants/${created.data.id}`, "DELETE"), context(created.data.id)));
  assert.equal((await payload(await grantsRoute.GET(req("/api/directory-grants")))).data.length, 0);

  // A request without the local credential is refused at the boundary, so a
  // grant cannot be added by anything that is not this workspace.
  const anonymous = new NextRequest("http://localhost/api/directory-grants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: root }) });
  assert.equal((await grantsRoute.POST(anonymous)).status, 401);

  // A refused location is reported as a validation error carrying the reason,
  // not as a server fault.
  const refused = await grantsRoute.POST(req("/api/directory-grants", "POST", { path: "\\\\fileserver\\share" }));
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.details.reason, "network-location");
});

test("a withdrawn folder is removed from every listing", async () => {
  const root = temporaryDirectory("ria-grant-");
  const created = await payload(await grantsRoute.POST(req("/api/directory-grants", "POST", { path: root })), 201);
  await payload(await grantIdRoute.DELETE(req(`/api/directory-grants/${created.data.id}`, "DELETE"), context(created.data.id)));

  assert.equal((await payload(await grantsRoute.GET(req("/api/directory-grants")))).data.length, 0);
  assert.equal((await payload(await grantsRoute.GET(req("/api/directory-grants?includeRevoked=true")))).data.length, 0);

  // One query means something here, and it is the only one accepted.
  assert.equal((await grantsRoute.GET(req("/api/directory-grants?includeRevoked=false"))).status, 200);
  assert.equal((await grantsRoute.GET(req("/api/directory-grants?anything=true"))).status, 400);
  assert.equal((await grantsRoute.GET(req("/api/directory-grants?includeRevoked=maybe"))).status, 400);
});

// --- 7-2 and 7-3: the tools the assistant may run inside a grant -------------

test("granting a folder offers the terminal, and does not restore retired tools", async () => {
  const { toolAvailability, listPublicToolCatalog, getToolDescriptor } = await import("@/tools/catalog");
  await createGrant({ path: temporaryDirectory("ria-grant-") });
  const catalog = await listPublicToolCatalog("chat");
  for (const id of ["listLocalFiles", "readLocalFile", "writeLocalFile"]) {
    assert.equal(getToolDescriptor(id), null);
    assert.equal(catalog.some(tool => tool.id === id), false);
    assert.equal((await toolAvailability(id)).available, false);
  }
  // Commands still wait for approval under the default rule; adding the folder is what offers the tool.
  assert.equal((await toolAvailability("runTerminalCommand")).available, true);
  assert.equal((await toolAvailability("createTask")).available, true);
});

test("listing walks a granted folder within its limits and says when it stopped", async () => {
  const { listGrantedFiles } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  mkdirSync(path.join(root, "notes", "deep"), { recursive: true });
  writeFileSync(path.join(root, "notes", "a.md"), "# A");
  writeFileSync(path.join(root, "notes", "deep", "b.txt"), "B");
  writeFileSync(path.join(root, ".env"), "SECRET=1");
  writeFileSync(path.join(root, "notes", "image.png"), "binary");
  const grant = await createGrant({ path: root });

  const listing = await listGrantedFiles({ grantId: grant.id, path: "", depth: 2 });
  const paths = listing.entries.map((entry) => entry.path);
  assert.ok(paths.includes("notes/a.md"), "a readable file is listed");
  // Two levels means two levels: the file inside the second-level folder is one
  // level too far down, and a listing that quietly returned it would be
  // reporting a depth the caller never asked for.
  assert.equal(paths.includes("notes/deep/b.txt"), false);
  assert.ok(paths.includes("notes/deep"), "a subfolder is listed");
  // Hidden entries are not advertised either: refusing to read them is not
  // useful if the listing still says they are there.
  assert.equal(paths.some((entry) => entry.includes(".env")), false);
  assert.equal(listing.truncated, null);

  // Depth is a limit, not a suggestion.
  const shallow = await listGrantedFiles({ grantId: grant.id, path: "", depth: 1 });
  assert.equal(shallow.entries.some((entry) => entry.path === "notes/deep/b.txt"), false);
  assert.match(String(shallow.truncated), /levels deep/);
});

test("a read is bounded by bytes as well as by characters, and never cuts a character in half", async () => {
  const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
  const { readGrantedFile } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "big.md"), "y".repeat(LOCAL_FILE_LIMITS.readBytes + 1));
  writeFileSync(path.join(root, "wide.md"), "\u4e2d".repeat(LOCAL_FILE_LIMITS.characters + 500));
  const grant = await createGrant({ path: root });

  // Under the single-file ceiling but over the budget one read may spend, so
  // it is refused rather than quietly shortened.
  assert.equal(await refusedBy(async () => readGrantedFile({ grantId: grant.id, path: "big.md" })), "too-large");

  // The character limit counts characters. A file of three-byte text loses a
  // hundred thousand of them, not a hundred thousand bytes, and what comes
  // back does not end in half a code point.
  const read = await readGrantedFile({ grantId: grant.id, path: "wide.md" });
  assert.equal(read.text.length, LOCAL_FILE_LIMITS.characters);
  assert.equal(read.truncated, true);
  assert.equal(read.text.includes("\ufffd"), false);
});

test("a file is read from inside the grant and nowhere else", async () => {
  const { readGrantedFile } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  const outside = temporaryDirectory("ria-outside-");
  writeFileSync(path.join(root, "notes.md"), "# Notes\nbody");
  writeFileSync(path.join(outside, "secret.md"), "not yours");
  const grant = await createGrant({ path: root });

  const read = await readGrantedFile({ grantId: grant.id, path: "notes.md" });
  assert.equal(read.text, "# Notes\nbody");
  assert.equal(read.truncated, false);
  assert.equal(read.grantLabel, grant.label);

  assert.equal(await refusedBy(async () => readGrantedFile({ grantId: grant.id, path: "../secret.md" })), "traversal");
  assert.equal(await refusedBy(async () => readGrantedFile({ grantId: grant.id, path: "missing.md" })), "not-found");
});

test("writing creates a new file and never replaces one that is already there", async () => {
  const { writeGrantedFile, bindWriteApproval } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });

  const firstBinding = await bindWriteApproval({ grantId: grant.id, path: "summary.md" });
  // Every write carries the state it was approved against. One that does not is refused:
  // there is nothing to check it against, and a write with no record of what was
  // approved is not a write that happened to be safe.
  assert.equal(await refusedBy(async () => writeGrantedFile({ grantId: grant.id, path: "unbound.md", content: "x" })), "outside-grant");
  assert.equal(existsSync(path.join(root, "unbound.md")), false, "an unbound write does not happen");
  const created = await writeGrantedFile({ grantId: grant.id, path: "summary.md", content: "# Summary", binding: firstBinding });
  assert.equal(created.created, true);
  assert.equal(readFileSync(path.join(root, "summary.md"), "utf8"), "# Summary");

  // The second attempt must leave the first file exactly as it was. The create
  // is exclusive, so the refusal and the check are the same operation.
  const secondBinding = await bindWriteApproval({ grantId: grant.id, path: "summary.md" });
  assert.equal(await refusedBy(async () => writeGrantedFile({ grantId: grant.id, path: "summary.md", content: "replaced", binding: secondBinding })), "not-a-file");
  assert.equal(readFileSync(path.join(root, "summary.md"), "utf8"), "# Summary");

  // A name that cannot be bound cannot be approved either, so it never reaches a
  // write. This is why the binding is required rather than merely checked.
  assert.equal(await refusedBy(async () => bindWriteApproval({ grantId: grant.id, path: "run.cmd" })), "unsupported-format");
  assert.equal(await refusedBy(async () => bindWriteApproval({ grantId: grant.id, path: "../escape.md" })), "traversal");

  assert.equal(existsSync(path.join(root, "..", "escape.md")), false);
  assert.equal(existsSync(path.join(root, "..", "escape.md")), false);
});

test("a grant withdrawn mid-turn stops the very next tool call", async () => {
  const { readGrantedFile, writeGrantedFile, listGrantedFiles } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "notes.md"), "ok");
  const grant = await createGrant({ path: root });

  assert.equal((await listGrantedFiles({ grantId: grant.id })).entries.length, 1);
  await revokeGrant(grant.id);
  for (const call of [
    () => listGrantedFiles({ grantId: grant.id }),
    () => readGrantedFile({ grantId: grant.id, path: "notes.md" }),
    () => writeGrantedFile({ grantId: grant.id, path: "new.md", content: "x" })
  ]) {
    assert.equal(await refusedBy(call), "outside-grant");
  }
  assert.equal(existsSync(path.join(root, "new.md")), false, "a withdrawn folder is not written to");
});

test("a read is truncated at the character limit and says so", async () => {
  const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
  const { readGrantedFile } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  writeFileSync(path.join(root, "long.md"), "y".repeat(LOCAL_FILE_LIMITS.characters + 500));
  const grant = await createGrant({ path: root });

  const read = await readGrantedFile({ grantId: grant.id, path: "long.md" });
  assert.equal(read.text.length, LOCAL_FILE_LIMITS.characters);
  assert.equal(read.truncated, true);
});

test("the write boundary enforces the content limit rather than trusting a caller to have parsed first", async () => {
  const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
  const { writeGrantedFile, bindWriteApproval } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });
  const binding = await bindWriteApproval({ grantId: grant.id, path: "huge.md" });

  assert.equal(
    await refusedBy(() =>
      writeGrantedFile({ grantId: grant.id, path: "huge.md", content: "x".repeat(LOCAL_FILE_LIMITS.characters + 1), binding })
    ),
    "too-large"
  );
  assert.equal(existsSync(path.join(root, "huge.md")), false, "an over-limit write leaves nothing behind");
});

test("an approval is bound to the folder and the target as they were when it was raised", async () => {
  const { bindWriteApproval } = await import("@/lib/local-files/tools");
  const { verifyWriteApproval } = await import("@/lib/local-files/approval");
  const { writeGrantedFile } = await import("@/lib/local-files/tools");
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });

  const binding = await bindWriteApproval({ grantId: grant.id, path: "summary.md" });
  assert.equal(binding.targetWasAbsent, true);
  assert.equal(binding.path, "summary.md");

  // Nothing changed: the approval still describes the act the user read.
  await verifyWriteApproval(binding);
  await writeGrantedFile({ grantId: grant.id, path: "summary.md", content: "# ok", binding });
  assert.equal(readFileSync(path.join(root, "summary.md"), "utf8"), "# ok");

  // A file that appeared after the proposal invalidates it. The user approved
  // creating a new file, not replacing one that turned up meanwhile.
  const second = await bindWriteApproval({ grantId: grant.id, path: "later.md" });
  writeFileSync(path.join(root, "later.md"), "someone else was here");
  assert.equal(await refusedBy(() => verifyWriteApproval(second)), "not-a-file");
  assert.equal(readFileSync(path.join(root, "later.md"), "utf8"), "someone else was here", "the other file is untouched");
});

test("an approval for one granted folder cannot write to another", async () => {
  const { bindWriteApproval, writeGrantedFile } = await import("@/lib/local-files/tools");
  const first = temporaryDirectory("ria-grant-");
  const second = temporaryDirectory("ria-grant-");
  const a = await createGrant({ path: first });
  const b = await createGrant({ path: second });
  const binding = await bindWriteApproval({ grantId: a.id, path: "summary.md" });
  assert.equal(await refusedBy(() => writeGrantedFile({ grantId: b.id, path: "summary.md", content: "approved", binding })), "outside-grant");
  assert.equal(existsSync(path.join(first, "summary.md")), false);
  assert.equal(existsSync(path.join(second, "summary.md")), false);
  await writeGrantedFile({ grantId: a.id, path: "summary.md", content: "approved", binding });
  assert.equal(readFileSync(path.join(first, "summary.md"), "utf8"), "approved");
});

test("using a folder is not the folder having changed", async () => {
  const { bindWriteApproval, writeGrantedFile } = await import("@/lib/local-files/tools");
  const { verifyWriteApproval } = await import("@/lib/local-files/approval");
  const { touchGrant } = await import("@/lib/local-files/grants");
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });
  const binding = await bindWriteApproval({ grantId: grant.id, path: "summary.md" });

  // The model can raise a write and a listing in the same step, and the listing
  // stamps the grant as used before the user has answered the write. The row
  // version an approval is bound to has to mean "the permission moved"; when it
  // also moved on use, an approved write was refused with a message claiming the
  // folder had changed while the user was deciding, which was not true.
  await touchGrant(grant.id);
  await touchGrant(grant.id);
  const used = await db.directoryGrant.findUnique({ where: { id: grant.id }, select: { lastUsedAt: true } });
  assert.ok(used?.lastUsedAt, "the use is still recorded for the settings page");

  await verifyWriteApproval(binding);
  await writeGrantedFile({ grantId: grant.id, path: "summary.md", content: "# ok", binding });
  assert.equal(readFileSync(path.join(root, "summary.md"), "utf8"), "# ok");
});

test("a withdrawn or replaced folder invalidates a pending approval", async () => {
  const { bindWriteApproval } = await import("@/lib/local-files/tools");
  const { verifyWriteApproval } = await import("@/lib/local-files/approval");
  const root = temporaryDirectory("ria-grant-");
  const grant = await createGrant({ path: root });
  const binding = await bindWriteApproval({ grantId: grant.id, path: "summary.md" });

  await revokeGrant(grant.id);
  assert.equal(await refusedBy(() => verifyWriteApproval(binding)), "outside-grant");

  // Granting the folder again creates a new permission, so an approval raised
  // against the withdrawn one does not carry over to the permission that
  // replaced it. The refusal comes from the real binding, not a forged one.
  const regranted = await createGrant({ path: root });
  assert.notEqual(regranted.id, grant.id);
  assert.equal(await refusedBy(() => verifyWriteApproval(binding)), "outside-grant");
  // The permission is genuinely back: an approval taken now describes the same act
  // and passes, which is what makes the refusal above about the withdrawal rather
  // than about the folder having stopped existing.
  await verifyWriteApproval(await bindWriteApproval({ grantId: regranted.id, path: "summary.md" }));
});

test("revealing a file re-checks the grant instead of trusting the caller", async () => {
  const revealRoute = await import("@/app/api/directory-grants/reveal/route");
  const root = temporaryDirectory("ria-grant-");
  const outside = temporaryDirectory("ria-outside-");
  writeFileSync(path.join(root, "notes.md"), "ok");
  writeFileSync(path.join(outside, "secret.md"), "not yours");
  const grant = await createGrant({ path: root });
  const post = (body: unknown) =>
    revealRoute.POST(req("/api/directory-grants/reveal", "POST", body));

  const revealed = await payload(await post({ grantId: grant.id, path: "notes.md" }));
  assert.equal(realpathSync.native(revealed.data.absolutePath), realpathSync.native(path.join(root, "notes.md")));

  // Every refusal the read path knows about is also a refusal here. The endpoint
  // exists to hand a file manager a path, so it must not become a way to ask
  // the service about paths outside a grant.
  for (const [path_, status] of [["../secret.md", 400], [".env", 400], ["missing.md", 400], ["run.cmd", 400]] as const) {
    assert.equal((await post({ grantId: grant.id, path: path_ })).status, status, path_);
  }
  assert.equal((await post({ grantId: grant.id, path: outside })).status, 400);

  await revokeGrant(grant.id);
  assert.equal((await post({ grantId: grant.id, path: "notes.md" })).status, 400);
});
