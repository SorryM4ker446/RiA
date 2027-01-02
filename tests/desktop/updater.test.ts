import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  compareVersions, diskFullVolume, installationRoot, installLauncher, launchInstaller, reconcileUpdateDirectory, removeEmptyVersionFolders, updateSpaceNeeds, UpdateService, verifyManifest, volumeOf,
  updateInstallInProgress, type UpdateManifest, type UpdateState,
} from "../../electron/updater";
import { DesktopBusy, type DesktopHandoff } from "../../electron/desktop-handoff";
import type { DesktopLogger } from "../../electron/logger";
import { probeUpdateLocation } from "../../electron/update-location";

const silent = { info: () => {}, warn: () => {}, error: () => {} };
const keys = generateKeyPairSync("ed25519");
const publicKey = String(keys.publicKey.export({ type: "spki", format: "pem" }));
const installerBytes = Buffer.from("fake msi bytes ".repeat(4096));
const setupBytes = Buffer.concat([installerBytes, Buffer.from("fake setup wrapper")]);
const setupArtifact = {
  filename: "RiA-Setup-1.2.4-x64.exe", bytes: setupBytes.length,
  sha256: createHash("sha256").update(setupBytes).digest("hex"),
};

function signed(fields: Partial<UpdateManifest> = {}, key: KeyObject = keys.privateKey) {
  const version = fields.version ?? "1.2.4";
  const payload = JSON.stringify({
    product: "RiA", version, platform: "win32", arch: "x64", filename: `RiA-${version}-x64.msi`,
    bytes: installerBytes.length, sha256: createHash("sha256").update(installerBytes).digest("hex"), ...fields,
  });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("base64") };
}

function temporary(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

/** A response whose body arrives in pieces, optionally waiting on a gate between them. */
function streamed(bytes: Buffer, gate?: Promise<void>): Response {
  const pieces = [bytes.subarray(0, 1024), bytes.subarray(1024)];
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index === 1 && gate) await gate;
      if (index < pieces.length) controller.enqueue(new Uint8Array(pieces[index++]));
      else controller.close();
    },
  }));
}

function service(directory: string, options: { requiredManifestFile?: string; currentVersion?: string; checkLocation?: ConstructorParameters<typeof UpdateService>[0]["checkLocation"]; manifest?: unknown; installer?: () => Response; launch?: () => Promise<void>; status?: number; freeSpace?: (path: string) => Promise<number>; logger?: DesktopLogger; blocked?: () => boolean; reserveInstall?: () => DesktopHandoff } = {}) {
  const requests: string[] = [];
  const launched: unknown[] = [];
  const states: UpdateState[] = [];
  const updates = new UpdateService({
    supported: true, currentVersion: options.currentVersion ?? "1.2.3", directory, publicKey, logger: options.logger ?? silent,
    requiredManifestFile: options.requiredManifestFile,
    checkLocation: options.checkLocation ?? (async () => ({ reason: "ok", directory })),
    installerCacheDirectory: join(directory, "..", "installer-cache"),
    freeSpace: options.freeSpace ?? (async () => Number.MAX_SAFE_INTEGER),
    manifestUrl: "https://updates.invalid/manifest.json",
    installerUrl: manifest => `https://updates.invalid/${manifest.filename}`,
    fetch: async (url, init) => {
      requests.push(url);
      if (url.endsWith("manifest.json")) {
        if (options.manifest instanceof Response) return options.manifest;
        return options.status ? new Response("", { status: options.status }) : Response.json(options.manifest ?? signed());
      }
      init?.signal?.throwIfAborted();
      return options.installer?.() ?? streamed(installerBytes);
    },
    launch: async plan => { launched.push(plan); await options.launch?.(); },
    onChange: state => states.push(state),
    blocked: options.blocked, reserveInstall: options.reserveInstall,
  });
  return { updates, requests, launched, states };
}

test("an unavailable or malformed location probe cannot authorize an update", async () => {
  const folder = temporary("ria-update-probe-");
  try {
    const missing = join(folder.root, "missing.exe");
    assert.deepEqual(await probeUpdateLocation(missing, folder.root, silent), { reason: "detection-failed" });
    const script = join(folder.root, "report.cjs");
    for (const report of ["invalid", JSON.stringify({ reason: "ok", requested: script }),
      JSON.stringify({ reason: "ok", requested: "different", registered: "D:\\App", directory: "D:\\App" })]) {
      writeFileSync(script, "console.log(" + JSON.stringify(report) + ")");
      assert.deepEqual(await probeUpdateLocation(process.execPath, script, silent), { reason: "detection-failed" });
    }
  } finally {
    folder.remove();
  }
});

test("location failures stop before any installer request and a corrected location can retry", async () => {
  const folder = temporary("ria-update-location-");
  try {
    for (const reason of ["missing-product", "missing-directory", "invalid-directory", "invalid-request", "mismatch", "detection-failed"] as const) {
      const run = service(folder.root, { checkLocation: async () => ({ reason }) });
      await run.updates.check();
      const state = await run.updates.apply();
      assert.deepEqual([state.phase, state.failure, state.locationIssue, run.requests.length, run.launched.length],
        ["available", "location", reason, 1, 0]);
      assert.deepEqual(readdirSync(folder.root), []);
    }
    let checks = 0;
    const run = service(folder.root, { checkLocation: async () => ++checks === 2 ?
      { reason: "mismatch" } : { reason: "ok", directory: folder.root } });
    await run.updates.check();
    const held = await run.updates.apply();
    assert.deepEqual([held.phase, held.locationIssue, run.launched.length], ["ready", "mismatch", 0]);
    assert.equal(existsSync(join(folder.root, "pending.json")), false);
    const installed = await run.updates.apply();
    assert.deepEqual([installed.phase, installed.locationIssue, checks, run.requests.length, run.launched.length],
      ["installing", null, 3, 2, 1]);
  } finally {
    folder.remove();
  }
});

test("the final installer verification includes changes made during location detection", async () => {
  const folder = temporary("ria-update-verify-");
  try {
    let checks = 0;
    const run = service(folder.root, { checkLocation: async () => {
      if (++checks === 2) writeFileSync(join(folder.root, "RiA-1.2.4-x64.msi"), "changed");
      return { reason: "ok", directory: folder.root };
    } });
    await run.updates.check();
    assert.equal((await run.updates.apply()).failure, "verification");
    assert.equal(run.launched.length, 0);
    assert.deepEqual(readdirSync(folder.root), []);
  } finally {
    folder.remove();
  }
});

test("cancelling during location detection cannot install a later download", async () => {
  const folder = temporary("ria-update-late-probe-");
  try {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const run = service(folder.root, { checkLocation: async signal => {
      if (first) {
        first = false;
        await gate;
        assert.equal(signal?.aborted, true);
      }
      return { reason: "ok", directory: folder.root };
    } });
    await run.updates.check();
    const cancelled = run.updates.apply();
    run.updates.cancelDownload();
    assert.equal((await run.updates.startDownload()).phase, "ready");
    release();
    assert.equal((await cancelled).phase, "ready");
    assert.equal(run.launched.length, 0);
    assert.equal(run.requests.length, 2);
  } finally {
    folder.remove();
  }
});

test("release versions compare numerically and anything else is refused", () => {
  assert.equal(compareVersions("0.1.10", "0.1.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("0.2.0", "1.0.0"), -1);
  assert.throws(() => compareVersions("1.0.0-beta", "1.0.0"));
});

test("a manifest is accepted only with a valid signature and consistent fields", () => {
  assert.equal(verifyManifest(signed(), publicKey).version, "1.2.4");
  const tampered = signed();
  tampered.payload = tampered.payload.replace("1.2.4", "9.9.9");
  assert.throws(() => verifyManifest(tampered, publicKey), /signature/);
  assert.throws(() => verifyManifest(signed({}, generateKeyPairSync("ed25519").privateKey), publicKey), /signature/);
  // Signed, but the file name would not be the one the version implies.
  assert.throws(() => verifyManifest(signed({ filename: "..\\..\\evil.msi" }), publicKey), /name/);
  assert.throws(() => verifyManifest(signed({ product: "Other" as "RiA" }), publicKey), /product/);
  assert.throws(() => verifyManifest(signed({ sha256: "abc" }), publicKey), /checksum/);
  assert.throws(() => verifyManifest(signed({ setup: { ...setupArtifact, filename: "RiA-Setup-1.2.3-x64.exe" } }), publicKey), /name/);
  assert.throws(() => verifyManifest({ payload: 1 }, publicKey), /malformed/);
});

test("a signed Setup is preferred and verified before handoff, while MSI-only releases still work", async () => {
  const folder = temporary("ria-update-setup-");
  try {
    const bundled = service(folder.root, { manifest: signed({ setup: setupArtifact }), installer: () => streamed(setupBytes) });
    assert.equal((await bundled.updates.check()).phase, "available");
    assert.deepEqual(bundled.requests, ["https://updates.invalid/manifest.json"]);
    assert.deepEqual(bundled.launched, []);
    assert.deepEqual(readdirSync(folder.root), []);
    assert.equal((await bundled.updates.apply()).phase, "installing");
    assert.equal(bundled.requests[1], `https://updates.invalid/${setupArtifact.filename}`);
    assert.deepEqual(bundled.launched[0], {
      installer: join(folder.root, setupArtifact.filename),
      installLog: join(folder.root, "install.log"),
      resultFile: join(folder.root, "install-result.json"),
    });
    assert.equal(bundled.states.find(state => state.phase === "downloading")?.total, setupBytes.length);

    const tampered = service(folder.root, { manifest: signed({ setup: setupArtifact }), installer: () => streamed(installerBytes) });
    await tampered.updates.check();
    assert.equal((await tampered.updates.apply()).failure, "verification");
    assert.equal(tampered.launched.length, 0);
    assert.equal(tampered.requests.length, 2);
  } finally {
    folder.remove();
  }
});

test("a check offers only a newer verified release and shares one request", async () => {
  const folder = temporary("ria-update-check-");
  try {
    const newer = service(folder.root);
    const [first, second] = await Promise.all([newer.updates.check(), newer.updates.check()]);
    assert.equal(newer.requests.length, 1);
    assert.equal(first.phase, "available");
    assert.equal(second.availableVersion, "1.2.4");

    for (const version of ["1.2.3", "1.2.2"]) {
      const same = service(folder.root, { manifest: signed({ version }) });
      assert.equal((await same.updates.check()).phase, "current");
    }
    // Nothing published yet is not a failure.
    const none = service(folder.root, { status: 404 });
    assert.deepEqual([(await none.updates.check()).phase, none.updates.getState().failure], ["current", null]);

    const forged = signed();
    forged.payload = forged.payload.replace("1.2.4", "2.0.0");
    const rejected = service(folder.root, { manifest: forged });
    const state = await rejected.updates.check();
    assert.deepEqual([state.phase, state.failure, state.availableVersion], ["idle", "verification", null]);

    const offline = service(folder.root, { status: 503 });
    assert.equal((await offline.updates.check()).failure, "network");
  } finally {
    folder.remove();
  }
});

test("only clients strictly below a signed, attainable minimum must update", async t => {
  const folder = temporary("ria-minimum-");
  t.after(folder.remove);
  for (const minimumSupportedVersion of [null, "", "1.2", "1.3.0", "1.2.5", 3]) {
    const manifest = signed({ minimumSupportedVersion } as UpdateManifest);
    assert.throws(() => verifyManifest(manifest, publicKey), /minimumSupportedVersion/);
    const invalid = service(folder.root, { manifest });
    assert.equal((await invalid.updates.check()).failure, "verification");
    assert.equal(invalid.updates.getState().minimumSupportedVersion, null);
  }
  const manifest = signed({ version: "1.3.0", minimumSupportedVersion: "1.2.10" });
  for (const currentVersion of ["1.2.10", "1.2.11", "1.3.0"]) {
    const run = service(folder.root, { manifest, currentVersion });
    assert.equal((await run.updates.check({ requiredOnly: true })).phase, "idle");
    assert.deepEqual(run.states, []);
    assert.ok(run.updates.lastCheckedAt);
    const manual = await run.updates.check();
    assert.equal(manual.minimumSupportedVersion, null);
    assert.equal(manual.phase, currentVersion === "1.3.0" ? "current" : "available");
  }
  const required = service(folder.root, { manifest, currentVersion: "1.2.9" });
  const state = await required.updates.check({ requiredOnly: true });
  assert.equal(state.minimumSupportedVersion, "1.2.10");
  assert.equal(state.availableVersion, "1.3.0");
  assert.equal(required.requests.length, 1);
  assert.equal((await required.updates.apply()).phase, "installing");
  assert.match(required.requests[1], /RiA-1\.3\.0-x64\.msi$/);
  assert.equal(required.launched.length, 1);
});

test("a manual check joining a required-only check can still discover optional releases", async t => {
  const folder = temporary("ria-check-join-");
  t.after(folder.remove);
  const run = service(folder.root);
  const check = run.updates.check({ requiredOnly: true });
  assert.equal((await run.updates.check()).availableVersion, "1.2.4");
  assert.equal((await check).minimumSupportedVersion, null);
  assert.equal(run.requests.length, 1);
});

test("a failed silent check promoted after cancellation cannot restore a cancelled download", async t => {
  const folder = temporary("ria-check-cancel-");
  t.after(folder.remove);
  const options = { status: 0 };
  const run = service(folder.root, options);
  await run.updates.check();
  const downloading = run.updates.apply();
  options.status = 503;
  const silent = run.updates.check({ requiredOnly: true });
  assert.equal(run.updates.cancelDownload().phase, "available");
  const visible = run.updates.check();
  assert.equal(run.updates.getState().phase, "checking");
  await Promise.all([downloading, silent, visible]);
  assert.equal(run.updates.getState().phase, "available");
  assert.equal(run.updates.getState().failure, "network");
  assert.equal((await run.updates.apply()).phase, "installing");
});

test("a verified requirement survives restarts, failed checks and failed downloads, until superseded", async t => {
  const folder = temporary("ria-update-restart-");
  t.after(folder.remove);
  const requiredManifestFile = join(folder.root, "requirement.json");
  const manifest = signed({ version: "1.3.0", minimumSupportedVersion: "1.2.4" });
  const directory = join(folder.root, "downloads");
  const run = service(directory, { requiredManifestFile, manifest, installer: () => new Response(null, { status: 503 }) });
  await run.updates.check();
  assert.equal((await run.updates.apply()).failure, "network");
  assert.equal(run.updates.getState().minimumSupportedVersion, "1.2.4");
  assert.deepEqual(JSON.parse(readFileSync(requiredManifestFile, "utf8")), manifest);
  for (const outcome of [{ status: 503 }, { status: 404 }, { manifest: signed() }, { manifest: { ...manifest, payload: signed().payload } }]) {
    const again = service(directory, { requiredManifestFile, ...outcome });
    const state = await again.updates.check({ requiredOnly: true });
    assert.deepEqual([state.phase, state.availableVersion, state.minimumSupportedVersion], ["available", "1.3.0", "1.2.4"]);
    assert.equal(again.launched.length, 0);
  }
  const withdrawn = service(directory, { requiredManifestFile, manifest: signed({ version: "1.4.0" }) });
  assert.equal((await withdrawn.updates.check({ requiredOnly: true })).phase, "idle");
  assert.equal(existsSync(requiredManifestFile), false);
  writeFileSync(requiredManifestFile, JSON.stringify(manifest));
  const upgraded = service(directory, { requiredManifestFile, currentVersion: "1.2.4", status: 503 });
  assert.equal((await upgraded.updates.check()).minimumSupportedVersion, null);
  assert.equal(existsSync(requiredManifestFile), false);
  writeFileSync(requiredManifestFile, JSON.stringify({ ...manifest, signature: "invalid" }));
  const invalid = service(directory, { requiredManifestFile, status: 503 });
  assert.equal((await invalid.updates.check()).minimumSupportedVersion, null);
});

test("a pending optional installer cannot prevent a later minimum check or be substituted for it", async t => {
  const folder = temporary("ria-optional-installer-");
  t.after(folder.remove);
  const options = { manifest: signed() };
  const run = service(folder.root, options);
  await run.updates.check();
  assert.equal((await run.updates.startDownload()).phase, "ready");
  assert.equal((await run.updates.check({ requiredOnly: true })).phase, "ready");
  options.manifest = signed({ version: "2.0.0", minimumSupportedVersion: "2.0.0" });
  assert.equal((await run.updates.check({ requiredOnly: true })).minimumSupportedVersion, "2.0.0");
  assert.equal((await run.updates.apply()).phase, "installing");
  assert.match(run.requests.at(-1)!, /RiA-2\.0\.0-x64\.msi$/);
  assert.equal(run.launched.length, 1);
});

test("no download or install starts while a data folder move owns the next start", async () => {
  const folder = temporary("ria-update-blocked-");
  try {
    let moving = true;
    const blocked = service(folder.root, { blocked: () => moving });
    await blocked.updates.check();
    assert.equal((await blocked.updates.startDownload()).phase, "available");
    assert.deepEqual(readdirSync(folder.root), [], "nothing is downloaded");
    moving = false;
    assert.equal((await blocked.updates.startDownload()).phase, "ready");
    moving = true;
    assert.equal((await blocked.updates.install()).phase, "ready");
    assert.equal(blocked.updates.getState().failure, "busy");
    assert.equal(blocked.launched.length, 0, "the installer is not started");
  } finally {
    folder.remove();
  }
});

test("a download is kept only when its bytes match the manifest", async () => {
  const folder = temporary("ria-update-download-");
  try {
    const good = service(folder.root);
    await good.updates.check();
    const ready = await good.updates.startDownload();
    assert.equal(ready.phase, "ready");
    assert.deepEqual(readdirSync(folder.root), ["RiA-1.2.4-x64.msi"]);
    assert.ok(good.states.some(state => state.phase === "downloading" && state.received > 0 && state.received < state.total));

    for (const body of [Buffer.from("x".repeat(installerBytes.length)), Buffer.concat([installerBytes, Buffer.from("extra")])]) {
      rmSync(folder.root, { recursive: true, force: true });
      const bad = service(folder.root, { installer: () => streamed(body) });
      await bad.updates.check();
      const state = await bad.updates.startDownload();
      assert.deepEqual([state.phase, state.failure], ["available", "verification"]);
      assert.deepEqual(readdirSync(folder.root), [], "a rejected download leaves nothing behind");
    }
  } finally {
    folder.remove();
  }
});

test("oversized update responses stop at the first excess chunk and release their streams", async () => {
  const folder = temporary("ria-update-limit-");
  try {
    for (const manifest of [true, false]) {
      let cancelled = false;
      let pulls = 0;
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulls === 1) controller.enqueue(new Uint8Array(manifest ? 64 * 1024 : installerBytes.length));
          else if (pulls === 2) controller.enqueue(new Uint8Array(1));
          else controller.error(new Error("Read beyond the limit"));
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }));
      const run = service(folder.root, manifest ? { manifest: response } : { installer: () => response });
      const checked = await run.updates.check();
      const result = manifest ? checked : await run.updates.apply();
      assert.equal(result.failure, "verification");
      assert.equal(pulls, 2);
      assert.equal(cancelled, true);
      assert.equal(response.body?.locked, false);
      assert.deepEqual(readdirSync(folder.root), []);
      assert.equal(run.launched.length, 0);
    }
  } finally {
    folder.remove();
  }
});

test("a cancelled download is removed and cannot report afterwards", async () => {
  const folder = temporary("ria-update-cancel-");
  try {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(installerBytes.subarray(0, 1024)); },
      cancel() { cancelled = true; },
    });
    const run = service(folder.root, { installer: () => new Response(body) });
    await run.updates.check();
    const downloading = run.updates.startDownload();
    await waitFor(() => run.updates.getState().received === 1024);
    assert.equal(run.updates.getState().phase, "downloading");
    assert.equal(run.updates.cancelDownload().phase, "available");
    const changes = run.states.length;
    assert.equal(cancelled, true);
    const settled = await downloading;
    assert.equal(body.locked, false);
    assert.deepEqual([settled.phase, settled.failure], ["available", null]);
    assert.equal(run.states.length, changes, "the cancelled download changed the state after it was cancelled");
    assert.deepEqual(readdirSync(folder.root), []);
  } finally {
    folder.remove();
  }
});

test("cancelling and retrying does not let the cancelled download remove the replacement Setup", async () => {
  const folder = temporary("ria-update-retry-");
  let resumeCancelled!: () => void;
  let resumeRetry!: () => void;
  const cancelledGate = new Promise<void>(resolve => { resumeCancelled = resolve; });
  const retryGate = new Promise<void>(resolve => { resumeRetry = resolve; });
  let attempt = 0;
  try {
    const run = service(folder.root, {
      manifest: signed({ setup: setupArtifact }),
      installer: () => streamed(setupBytes, ++attempt === 1 ? cancelledGate : retryGate),
    });
    await run.updates.check();
    const first = run.updates.startDownload();
    await waitFor(() => run.updates.getState().received === 1024);
    run.updates.cancelDownload();
    const second = run.updates.startDownload();
    await waitFor(() => run.updates.getState().received === 1024);
    resumeCancelled();
    await first;
    resumeRetry();
    assert.equal((await second).phase, "ready");
    assert.deepEqual(readdirSync(folder.root), [setupArtifact.filename]);
    assert.deepEqual(readFileSync(join(folder.root, setupArtifact.filename)), setupBytes);
  } finally {
    resumeCancelled();
    resumeRetry();
    folder.remove();
  }
});

test("installing re-verifies the download, records the attempt and hands over the paths", async () => {
  const folder = temporary("ria-update-install-");
  try {
    const run = service(folder.root);
    await run.updates.check();
    await run.updates.startDownload();
    const state = await run.updates.install();
    assert.equal(state.phase, "installing");
    assert.deepEqual(run.launched, [{
      installer: join(folder.root, "RiA-1.2.4-x64.msi"),
      installLog: join(folder.root, "install.log"),
      resultFile: join(folder.root, "install-result.json"),
    }]);
    assert.equal(JSON.parse(readFileSync(join(folder.root, "pending.json"), "utf8")).version, "1.2.4");

    // The file changed on disk between download and install.
    rmSync(folder.root, { recursive: true, force: true });
    const swapped = service(folder.root);
    await swapped.updates.check();
    await swapped.updates.startDownload();
    writeFileSync(join(folder.root, "RiA-1.2.4-x64.msi"), "replaced");
    const refused = await swapped.updates.install();
    assert.deepEqual([refused.phase, refused.failure, swapped.launched.length], ["available", "verification", 0]);
    assert.deepEqual(readdirSync(folder.root), []);

    // The installer step could not be started: the download is kept for another try.
    rmSync(folder.root, { recursive: true, force: true });
    const blocked = service(folder.root, { launch: async () => { throw new Error("blocked"); } });
    await blocked.updates.check();
    await blocked.updates.startDownload();
    const failed = await blocked.updates.install();
    assert.deepEqual([failed.phase, failed.failure], ["ready", "install"]);
    assert.deepEqual(readdirSync(folder.root), ["RiA-1.2.4-x64.msi"]);
  } finally {
    folder.remove();
  }
});

test("one request downloads and installs, and a cancelled download installs nothing", async () => {
  const folder = temporary("ria-update-apply-");
  try {
    const run = service(folder.root);
    await run.updates.check();
    const state = await run.updates.apply();
    assert.equal(state.phase, "installing");
    assert.equal(run.launched.length, 1);
    assert.deepEqual(run.states.map(item => item.phase).filter((phase, index, all) => phase !== all[index - 1]),
      ["checking", "available", "downloading", "ready", "installing"]);

    rmSync(folder.root, { recursive: true, force: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cancelled = service(folder.root, { installer: () => streamed(installerBytes, gate) });
    await cancelled.updates.check();
    const applying = cancelled.updates.apply();
    await new Promise(resolve => setTimeout(resolve, 50));
    cancelled.updates.cancelDownload();
    release();
    assert.equal((await applying).phase, "available");
    assert.equal(cancelled.launched.length, 0);

    // A failed install keeps the verified download, and asking again retries the install alone.
    rmSync(folder.root, { recursive: true, force: true });
    let attempts = 0;
    const retried = service(folder.root, { launch: async () => { if (++attempts === 1) throw new Error("blocked"); } });
    await retried.updates.check();
    assert.deepEqual([(await retried.updates.apply()).phase, retried.updates.getState().failure], ["ready", "install"]);
    assert.equal((await retried.updates.apply()).phase, "installing");
    assert.equal(retried.requests.filter(url => url.endsWith(".msi")).length, 1);
  } finally {
    folder.remove();
  }
});

test("an update needs its download's size where it is saved and two package copies plus headroom on the system volume", () => {
  const megabytes = (count: number) => count * 1024 * 1024;
  const bytes = megabytes(223), headroom = megabytes(128);
  // The default case: the download in %TEMP% and Windows Installer's copies both on C:.
  assert.deepEqual([...updateSpaceNeeds({ downloadDirectory: "C:\\Users\\u\\AppData\\Local\\Temp\\RiA-updates", installerCacheDirectory: "C:\\Windows\\Installer", bytes, downloaded: false })],
    [["C:", bytes * 3 + headroom]]);
  assert.deepEqual([...updateSpaceNeeds({ downloadDirectory: "D:\\temp\\RiA-updates", installerCacheDirectory: "c:\\windows\\Installer", bytes, downloaded: false })],
    [["D:", bytes], ["C:", bytes * 2 + headroom]]);
  // A finished download already occupies its space.
  assert.deepEqual([...updateSpaceNeeds({ downloadDirectory: "C:\\temp", installerCacheDirectory: "C:\\Windows\\Installer", bytes, downloaded: true })],
    [["C:", bytes * 2 + headroom]]);
  // Setup stages its MSI beside the download volume; Windows Installer uses the system volume.
  assert.deepEqual([...updateSpaceNeeds({ downloadDirectory: "D:\\temp", installerCacheDirectory: "C:\\Windows\\Installer",
    bytes: bytes + megabytes(1), packageBytes: bytes, downloaded: false })],
  [["D:", bytes * 2 + megabytes(1)], ["C:", bytes * 2 + headroom]]);
  assert.equal(volumeOf("e:\\RiA\\app-0.1.18"), "E:");
});

test("an update the disk cannot take is refused before the download and again before the installer runs", async () => {
  const folder = temporary("ria-update-space-");
  try {
    let free = 0;
    const run = service(folder.root, { freeSpace: async () => free });
    await run.updates.check();
    const refused = await run.updates.apply();
    assert.deepEqual([refused.phase, refused.failure, refused.shortfall?.volume, refused.shortfall?.available], ["available", "space", volumeOf(folder.root), 0]);
    assert.ok(refused.shortfall!.required > installerBytes.length * 3);
    assert.equal(run.requests.filter(url => url.endsWith(".msi")).length, 0, "nothing is downloaded");

    // Space freed: the download goes ahead; space used up again before installing: the verified download is kept.
    free = Number.MAX_SAFE_INTEGER;
    assert.deepEqual([(await run.updates.startDownload()).phase, run.updates.getState().shortfall], ["ready", null]);
    free = 1024;
    const held = await run.updates.install();
    assert.deepEqual([held.phase, held.failure, held.shortfall?.available, run.launched.length], ["ready", "space", 1024, 0]);
    assert.deepEqual(readdirSync(folder.root), ["RiA-1.2.4-x64.msi"], "no install attempt is recorded");

    free = Number.MAX_SAFE_INTEGER;
    const installed = await run.updates.apply();
    assert.deepEqual([installed.phase, installed.failure, installed.shortfall, run.launched.length], ["installing", null, null, 1]);
    assert.equal(run.requests.filter(url => url.endsWith(".msi")).length, 1, "the retry reuses the download");

    // Free space that cannot be read does not stand in the way.
    rmSync(folder.root, { recursive: true, force: true });
    const unknown = service(folder.root, { freeSpace: async () => { throw new Error("unavailable"); } });
    await unknown.updates.check();
    assert.equal((await unknown.updates.apply()).phase, "installing");
  } finally {
    folder.remove();
  }
});

test("a Windows Installer log is read for the drive that ran out of space, in either of its encodings", () => {
  const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  assert.equal(diskFullVolume(utf16("MSI (s) (24:00) [07:55:07:913]: Note: 1: 1601 2: C: 3: 218,345 4: 208,524 \r\n")), "C:");
  assert.equal(diskFullVolume(utf16("MSI (s) (88:30) [08:10:45:426]: Note: 1: 1307 2: e:\\RiA\\app-0.1.18\\RiA.exe \r\n")), "E:");
  assert.equal(diskFullVolume(Buffer.from("Note: 1: 1307 2: D:\\x.msi")), "D:");
  // Other notes, and messages in the installer's language, are not read as a full disk.
  assert.equal(diskFullVolume(utf16("Note: 1: 2205 2:  3: Error \r\nNote: 1: 1402 2: HKEY_LOCAL_MACHINE\\Software 3: 2 \r\n磁盘空间不足")), null);
});

test("the update folder is emptied at start-up and the outcome of the last install is reported", async () => {
  const folder = temporary("ria-update-reconcile-");
  try {
    const directory = join(folder.root, "updates");
    const logs = join(folder.root, "logs");
    mkdirSync(logs);
    const prepare = (files: Record<string, string>) => {
      mkdirSync(directory, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
    };
    const reconcile = (currentVersion: string) => reconcileUpdateDirectory({ directory, currentVersion, logsDirectory: logs, logger: silent });

    prepare({ "pending.json": '{"version":"1.2.4"}', "install-result.json": '{"exitCode":0}', "install.log": "ok" });
    assert.deepEqual(await reconcile("1.2.4"), { outcome: "installed", version: "1.2.4" });
    assert.equal(existsSync(directory), false);

    // PowerShell may write a byte-order mark.
    prepare({ "pending.json": '{"version":"1.2.4"}', "install-result.json": '\uFEFF{"exitCode":1602}', "install.log": "cancelled" });
    assert.deepEqual(await reconcile("1.2.3"), { outcome: "cancelled", version: "1.2.4" });
    assert.equal(existsSync(directory), false);

    prepare({ "pending.json": '{"version":"1.2.4"}', "install-result.json": '{"exitCode":1603}', "install.log": "failure details" });
    assert.deepEqual(await reconcile("1.2.3"), { outcome: "failed", version: "1.2.4", exitCode: 1603, logFile: join(logs, "update-install.log"), diskFull: null });
    assert.equal(readFileSync(join(logs, "update-install.log"), "utf8"), "failure details");
    assert.equal(existsSync(directory), false);

    for (const [message, reason] of [
      ["\uFEFFRIA_UPDATE_LOCATION=mismatch\r\nRequested: D:\\RiA", "mismatch"],
      ["The installed MSI directory does not match the requested update directory.", "detection-failed"],
      ["RIA_UPDATE_LOCATION=unknown", undefined],
    ] as const) {
      prepare({ "pending.json": '{"version":"1.2.4"}', "install-result.json": '{"exitCode":1603}', "install.log": message });
      const result = await reconcile("1.2.3");
      assert.ok(result?.outcome === "failed");
      assert.equal(result.locationIssue, reason);
    }

    // Windows Installer's own UTF-16 log says which drive ran out of space while it cached the package.
    const msiLog = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "pending.json"), '{"version":"1.2.4"}');
    writeFileSync(join(directory, "install-result.json"), '{"exitCode":1603}');
    writeFileSync(join(directory, "install.log"), msiLog("MSI (s) (88:30) [08:10:45:426]: Note: 1: 1307 2: C:\\WINDOWS\\Installer\\215fe321.msi \r\n"));
    assert.deepEqual(await reconcile("1.2.3"), { outcome: "failed", version: "1.2.4", exitCode: 1603, logFile: join(logs, "update-install.log"), diskFull: "C:" });

    prepare({ "pending.json": '{"version":"1.2.4"}', "install-result.json": '{"exitCode":1603}', "install.log": "Burn failed" });
    writeFileSync(join(directory, "install_000_RiAMsi.log"), msiLog("Note: 1: 1307 2: D:\\cache\\package.msi"));
    assert.deepEqual(await reconcile("1.2.3"), { outcome: "failed", version: "1.2.4", exitCode: 1603, logFile: join(logs, "update-install.log"), diskFull: "D:" });

    // The installer step never ran.
    prepare({ "pending.json": '{"version":"1.2.4"}' });
    assert.deepEqual(await reconcile("1.2.3"), { outcome: "failed", version: "1.2.4", exitCode: null, logFile: null, diskFull: null });

    prepare({ "RiA-1.2.4-x64.msi.partial": "half", "RiA-1.2.4-x64.msi": "never installed" });
    assert.equal(await reconcile("1.2.3"), null);
    assert.equal(existsSync(directory), false);
    assert.equal(await reconcile("1.2.3"), null, "a missing folder is the normal case");
  } finally {
    folder.remove();
  }
});

test("empty folders of replaced versions are removed beside the running one, and nothing else", async () => {
  const folder = temporary("ria-version-folders-");
  try {
    const root = folder.root;
    const make = (path: string, file?: string) => { mkdirSync(join(root, path), { recursive: true }); if (file) writeFileSync(join(root, path, file), "kept"); };
    make("app-1.2.3", "RiA.exe");        // the running version
    make("app-1.2.2");                   // left empty by an upgrade
    make("APP-1.2.1");                   // the same, in another case
    make("app-1.2.0", "notes.txt");      // still holds something
    make("app-1.1.9/resources");         // not empty either
    make("backup");                      // not a version folder
    const logged: unknown[][] = [];
    const logger = { ...silent, info: (...args: unknown[]) => { logged.push(args); } };
    const removed = await removeEmptyVersionFolders(join(root, "app-1.2.3", "RiA.exe"), logger);
    assert.deepEqual(removed.map(path => path.slice(root.length + 1)).sort(), ["APP-1.2.1", "app-1.2.2"]);
    assert.deepEqual(readdirSync(root).sort(), ["app-1.1.9", "app-1.2.0", "app-1.2.3", "backup"]);
    assert.equal(logged.length, 1);
    // Outside a versioned folder (a development run) nothing is looked at.
    make("app-0.0.1");
    assert.deepEqual(await removeEmptyVersionFolders(join(root, "RiA.exe"), logger), []);
    assert.ok(existsSync(join(root, "app-0.0.1")));
  } finally {
    folder.remove();
  }
});

test("every step of an update is written to the desktop log", async () => {
  const folder = temporary("ria-update-log-");
  try {
    const messages: string[] = [];
    const record = (level: string) => (message: string) => { messages.push(`${level} ${message}`); };
    const logger = { info: record("info"), warn: record("warn"), error: record("error") };
    const run = service(folder.root, { logger });
    await run.updates.check();
    await run.updates.apply();
    assert.deepEqual(messages, [
      "info Update available", "info Downloading update", "info Update downloaded and verified", "info Update handed to Windows Installer",
    ]);

    messages.length = 0;
    rmSync(folder.root, { recursive: true, force: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cancelled = service(folder.root, { logger, installer: () => streamed(installerBytes, gate) });
    await cancelled.updates.check();
    const applying = cancelled.updates.apply();
    await new Promise(resolve => setTimeout(resolve, 50));
    cancelled.updates.cancelDownload();
    release();
    await applying;
    assert.deepEqual(messages, ["info Update available", "info Downloading update", "info Update download cancelled"]);

    messages.length = 0;
    const current = service(folder.root, { logger, manifest: signed({ version: "1.2.3" }) });
    await current.updates.check();
    assert.deepEqual(messages, ["info Update check: up to date"]);
  } finally {
    folder.remove();
  }
});

test("the installation root is the folder above the versioned application folder", () => {
  assert.equal(installationRoot(join("D:\\Apps\\RiA", "app-0.1.15", "RiA.exe")), join("D:\\Apps\\RiA"));
  assert.equal(installationRoot(join("D:\\Portable", "RiA.exe")), join("D:\\Portable"));
});

const windowsHandoff = { skip: process.platform !== "win32", timeout: 60_000 };
test("the launcher sees the handoff even if RiA exits during its process query", () => {
  let registered = false, processQueries = 0, launches = 0;
  const script = installLauncher({
    installer: "update.msi", installLog: "install.log", resultFile: "install-result.json",
    installRoot: "RiA", relaunch: "RiA.exe", waitForPid: 42,
  });
  const files = {
    FileExists: () => registered,
    CreateTextFile: () => ({ Write() {}, Close() {} }),
    MoveFile() {}, DeleteFile() {},
  };
  runInNewContext(script, {
    ActiveXObject: function (name: string) {
      return name === "WScript.Shell" ? { Run: () => { launches++; return 0; } } : files;
    },
    GetObject: () => ({
      ExecQuery() {
        if (++processQueries === 1) return { Count: 1 };
        registered = true;
        return { Count: 0 };
      },
    }),
    WScript: { Sleep() {}, Quit: (code: number) => assert.fail(`launcher quit with ${code}`) },
  });
  assert.equal(launches, 2, "the installer runs first and the app relaunches afterwards");
});
test("the Windows launcher waits for the app, runs the MSI, records the result and relaunches", windowsHandoff, () => testInstallerHandoff("msi"));
test("the Windows launcher runs Setup with its progress window and carries the original install root", windowsHandoff, () => testInstallerHandoff("exe"));
test("Setup requiring a restart records the result without relaunching RiA", windowsHandoff, () => testInstallerHandoff("exe", 3010));
test("an early Windows Script Host exit leaves the application running and the installer available for retry", windowsHandoff, async () => {
  const folder = temporary("ria-update-host-exit-");
  try {
    // A system executable that exits on these arguments without running the script.
    copyFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "where.exe"), join(folder.root, "wscript.exe"));
    const installer = join(folder.root, setupArtifact.filename);
    writeFileSync(installer, setupBytes);
    await assert.rejects(launchInstaller({
      installer, installLog: join(folder.root, "install.log"), resultFile: join(folder.root, "install-result.json"),
      installRoot: folder.root, relaunch: process.execPath, waitForPid: process.pid,
    }, { directory: folder.root, system: folder.root }), /exited before the update launcher was ready/);
    assert.equal(updateInstallInProgress(folder.root), false);
    assert.ok(existsSync(installer));
  } finally {
    folder.remove();
  }
});

test("the Windows launcher preserves literal percent signs in the executable path", windowsHandoff, async () => {
  const folder = temporary("ria-update-literal-path-");
  try {
    const literalFolder = join(folder.root, "%SystemRoot%");
    mkdirSync(literalFolder);
    const installer = join(literalFolder, setupArtifact.filename);
    const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
    // The stand-in returns an argument error, proving the executable was found.
    copyFileSync(join(system, "where.exe"), installer);
    const resultFile = join(folder.root, "install-result.json");
    const application = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    try {
      await launchInstaller({
        installer, installLog: join(folder.root, "install.log"), resultFile,
        installRoot: folder.root, relaunch: join(folder.root, "no-relaunch.exe"), waitForPid: application.pid!,
      }, { directory: folder.root, system, installer: { program: installer, window: 0 } });
    } finally {
      application.stdin!.end();
    }
    await waitFor(() => existsSync(resultFile));
    const { exitCode } = JSON.parse(readFileSync(resultFile, "utf8")) as { exitCode: number };
    assert.ok(Number.isInteger(exitCode) && exitCode > 0, "the literal path was passed to the process launcher");
  } finally {
    folder.remove();
  }
});

async function waitFor(condition: () => boolean, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(condition(), "the expected update state did not arrive");
}

async function testInstallerHandoff(format: "msi" | "exe", exitCode = 1603) {
  const setup = format === "exe";
  // A quote, spaces and characters outside the ANSI code page in every path the script has to carry.
  const folder = temporary("ria update it's 更新-");
  try {
    const root = join(folder.root, "Install Root");
    mkdirSync(root);
    const installer = join(folder.root, setup ? setupArtifact.filename : "RiA-1.2.4-x64.msi");
    writeFileSync(installer, "installer");
    // Records the arguments it received as UTF-8, as Windows Installer receives them: as Unicode.
    const fakeInstaller = join(folder.root, "fake installer.cmd");
    writeFileSync(join(folder.root, "record.js"), `const { writeFileSync } = require("node:fs"), { join } = require("node:path"); writeFileSync(join(__dirname, "arguments.json"), JSON.stringify(process.argv.slice(2))); writeFileSync(join(__dirname, "cwd.txt"), process.cwd()); writeFileSync(join(__dirname, "update-root.txt"), process.env.RIA_SETUP_UPDATE_ROOT ?? ""); process.exit(${exitCode});`);
    writeFileSync(fakeInstaller, `@"${process.execPath}" "%~dp0record.js" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
    const relaunch = join(root, "relaunch.cmd");
    writeFileSync(relaunch, `@echo relaunched> "%~dp0relaunched.txt"\r\n`);
    const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
    const application = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const exited = new Promise<number>(resolve => application.once("exit", () => resolve(Date.now())));
    // Detached through Windows Script Host, exactly as the application starts it:
    // a detached PowerShell started this way once exited without running anything.
    let pid: number;
    try {
      await launchInstaller({
        installer, installLog: join(folder.root, "install.log"), resultFile: join(folder.root, "install-result.json"),
        installRoot: root, relaunch, waitForPid: application.pid!,
      }, { directory: folder.root, system, installer: { program: fakeInstaller, window: 0 } });
      pid = (JSON.parse(readFileSync(join(folder.root, "install-owner.json"), "utf8")) as { pid: number }).pid;
      assert.ok(updateInstallInProgress(folder.root));
      assert.equal(await reconcileUpdateDirectory({ directory: folder.root, currentVersion: "1.2.3", logsDirectory: root, logger: silent }), null);
      assert.ok(existsSync(installer), "starting RiA must leave the active installer and handoff in place");
    } finally {
      application.stdin!.end();
    }
    const relaunched = join(root, "relaunched.txt");
    await waitFor(() => {
      try { process.kill(pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    }, 45_000);
    const applicationExit = await exited;
    if (exitCode === 3010) assert.equal(existsSync(relaunched), false, "RiA must wait for Windows to restart");
    else await waitFor(() => existsSync(relaunched));
    assert.equal(updateInstallInProgress(folder.root), false, "the completed handoff must release startup");

    const argumentsFile = join(folder.root, "arguments.json");
    assert.ok(statSync(argumentsFile).mtimeMs >= applicationExit - 50, "the installer ran before the application exited");
    const log = join(folder.root, "install.log");
    assert.deepEqual(JSON.parse(readFileSync(argumentsFile, "utf8")), setup
      ? ["-passive", "-norestart", "-log", log]
      : ["/i", installer, "/passive", "/norestart", "/L*V", log, `APPLICATIONROOTDIRECTORY=${root}`]);
    if (setup) assert.equal(readFileSync(join(folder.root, "update-root.txt"), "utf8"), root);
    assert.deepEqual(JSON.parse(readFileSync(join(folder.root, "install-result.json"), "utf8")), { exitCode });
    // Not the application's folder: a process's current directory cannot be removed, so an inherited one survived the upgrade.
    assert.equal(readFileSync(join(folder.root, "cwd.txt"), "utf8").toLowerCase(), system.toLowerCase());
    assert.equal(existsSync(installer), false, "the installer was not deleted after the installation");
  } finally {
    folder.remove();
  }
}

test("an active workspace defers installation without a pending marker and preserves the verified download", async () => {
  const folder = temporary("ria-install-reservation-");
  let busy = true, releases = 0;
  try {
    const run = service(folder.root, { reserveInstall: () => ({
      kind: "update", assertCurrent() {}, release() { releases++; },
      async acquire() { if (busy) throw new DesktopBusy(); },
    }) });
    await run.updates.check();
    const deferred = await run.updates.apply();
    assert.equal(deferred.phase, "ready");
    assert.equal(deferred.failure, "busy");
    assert.equal(run.launched.length, 0);
    assert.equal(releases, 1);
    assert.equal(updateInstallInProgress(folder.root), false);
    busy = false;
    assert.equal((await run.updates.apply()).phase, "installing");
    assert.equal(run.launched.length, 1);
    assert.equal(releases, 1);
    assert.equal(run.requests.length, 2, "retry reused the verified installer");
  } finally { folder.remove(); }
});
