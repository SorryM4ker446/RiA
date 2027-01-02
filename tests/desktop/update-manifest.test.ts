import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { verifyManifest } from "../../electron/updater";
// The release scripts are untyped JavaScript under scripts/, so they resolve as implicit any.
import { writeUpdateManifest } from "../../scripts/update-manifest.mjs";
import { generateUpdateSigningKey } from "../../scripts/update-signing-key.mjs";

const msiBytes = Buffer.alloc(1234, 1);
const sha256 = createHash("sha256").update(msiBytes).digest("hex");

function release(version = "1.4.0") {
  const root = mkdtempSync(join(tmpdir(), "ria-update-manifest-"));
  const keys = generateKeyPairSync("ed25519");
  const publicKey = String(keys.publicKey.export({ type: "spki", format: "pem" }));
  mkdirSync(join(root, "electron"));
  writeFileSync(join(root, "electron", "update-signing-key.ts"), `export const UPDATE_SIGNING_PUBLIC_KEY = \`${publicKey}\`;\n`);
  writeFileSync(join(root, "package.json"), JSON.stringify({ productName: "RiA", version: "1.4.0" }));
  const directory = join(root, "out", "make", "wix", "x64");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `RiA-${version}-x64.msi`), msiBytes);
  writeFileSync(join(directory, "verification.json"), JSON.stringify({
    version, platform: "win32", arch: "x64", artifacts: [{ filename: `RiA-${version}-x64.msi`, bytes: 1234, sha256 }],
  }));
  return { root, directory, publicKey, privateKey: String(keys.privateKey.export({ type: "pkcs8", format: "pem" })), remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("the release manifest is signed with the key the application ships with", async () => {
  const fixture = release();
  try {
    const written = await writeUpdateManifest(fixture.root, fixture.privateKey);
    const manifest = verifyManifest(JSON.parse(readFileSync(written.path, "utf8")), fixture.publicKey);
    assert.deepEqual(manifest, { product: "RiA", version: "1.4.0", platform: "win32", arch: "x64", filename: "RiA-1.4.0-x64.msi", bytes: 1234, sha256 });

    // A different key would publish a release no installed copy can accept.
    const other = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    await assert.rejects(writeUpdateManifest(fixture.root, other), /does not match/);
    await assert.rejects(writeUpdateManifest(fixture.root, ""), /RIA_UPDATE_SIGNING_KEY/);
  } finally {
    fixture.remove();
  }
});

test("a signed minimum can equal or precede the release and cannot be removed without invalidating the signature", async () => {
  const fixture = release();
  try {
    for (const minimumSupportedVersion of ["0.10.20", "1.3.19", "1.4.0"]) {
      const written = await writeUpdateManifest(fixture.root, fixture.privateKey, { minimumSupportedVersion });
      const document = JSON.parse(readFileSync(written.path, "utf8"));
      assert.equal(verifyManifest(document, fixture.publicKey).minimumSupportedVersion, minimumSupportedVersion);
      const data = JSON.parse(document.payload);
      delete data.minimumSupportedVersion;
      assert.throws(() => verifyManifest({ ...document, payload: JSON.stringify(data) }, fixture.publicKey), /signature/);
    }
    const path = join(fixture.directory, "update-manifest.json");
    const previous = readFileSync(path, "utf8");
    for (const minimumSupportedVersion of [null, false, 123, "", " ", "1.4", "v1.2.3", "1.2.3-beta", "0.9007199254740992.1", "1.4.1", "1.10.0", "2.0.0"]) {
      await assert.rejects(writeUpdateManifest(fixture.root, fixture.privateKey, { minimumSupportedVersion }), /minimumSupportedVersion/);
    }
    assert.equal(readFileSync(path, "utf8"), previous);
  } finally {
    fixture.remove();
  }
});

test("the release command validates blank, explicit and invalid workflow inputs without a signing key or installers", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("scripts/update-manifest.mjs"), "--check-version", ...args], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, RIA_UPDATE_SIGNING_KEY: "" },
  });
  const { version } = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.equal(run("--minimum-supported-version=").status, 0);
  assert.equal(run("--minimum-supported-version", version).status, 0);
  assert.match(run("--minimum-supported-version=1.2").stderr, /minimumSupportedVersion/);
  assert.match(run("--minimum-supported-version=0.0.1", "--minimum-supported-version=0.0.2").stderr, /only once/);
});

test("a release can require Setup, signing both installers in one legacy-compatible manifest", async () => {
  const fixture = release();
  try {
    await assert.rejects(writeUpdateManifest(fixture.root, fixture.privateKey, { requireSetup: true }), /missing its Setup/);
    const verification = join(fixture.directory, "verification.json");
    const record = JSON.parse(readFileSync(verification, "utf8"));
    const filename = "RiA-Setup-1.4.0-x64.exe";
    const bytes = Buffer.alloc(5678, 2);
    const setup = { filename, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    writeFileSync(join(fixture.directory, filename), bytes);
    writeFileSync(verification, JSON.stringify({ ...record, artifacts: [...record.artifacts, setup] }));
    const written = await writeUpdateManifest(fixture.root, fixture.privateKey, { requireSetup: true, minimumSupportedVersion: "1.3.0" });
    const manifest = verifyManifest(JSON.parse(readFileSync(written.path, "utf8")), fixture.publicKey);
    assert.equal(manifest.minimumSupportedVersion, "1.3.0");
    assert.deepEqual(manifest.setup, setup);
    assert.equal(manifest.filename, record.artifacts[0].filename);
    assert.equal(manifest.sha256, record.artifacts[0].sha256);
    writeFileSync(join(fixture.directory, filename), Buffer.alloc(bytes.length, 3));
    await assert.rejects(writeUpdateManifest(fixture.root, fixture.privateKey, { requireSetup: true }), /bytes do not match/);
  } finally {
    fixture.remove();
  }
});

test("the release manifest refuses an installer record for another version", async () => {
  const fixture = release("1.3.9");
  try {
    await assert.rejects(writeUpdateManifest(fixture.root, fixture.privateKey), /package version/);
  } finally {
    fixture.remove();
  }
});

test("a new signing key is written outside the repository and replaces the shipped public key", async () => {
  const fixture = release();
  const outside = mkdtempSync(join(tmpdir(), "ria-signing-key-"));
  try {
    await assert.rejects(generateUpdateSigningKey(fixture.root, join(fixture.root, "key.pem")), /outside the repository/);
    const keyFile = join(outside, "key.pem");
    await generateUpdateSigningKey(fixture.root, keyFile);
    assert.notEqual(readFileSync(join(fixture.root, "electron", "update-signing-key.ts"), "utf8").includes(fixture.publicKey), true);
    // The new pair signs a manifest the new public key accepts.
    await writeUpdateManifest(fixture.root, readFileSync(keyFile, "utf8"));
    await assert.rejects(generateUpdateSigningKey(fixture.root, keyFile), /EEXIST/);
  } finally {
    fixture.remove();
    rmSync(outside, { recursive: true, force: true });
  }
});
