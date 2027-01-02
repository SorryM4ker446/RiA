import { createPublicKey, verify } from "node:crypto";

export type UpdateArtifact = { filename: string; bytes: number; sha256: string };
export type UpdateManifest = UpdateArtifact & {
  product: "RiA";
  version: string;
  minimumSupportedVersion?: string;
  platform: "win32";
  arch: "x64";
  setup?: UpdateArtifact;
};

export class VerificationError extends Error {}
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024;

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value)
    && value.split(".").every(part => Number.isSafeInteger(Number(part)));
}

export function compareVersions(left: string, right: string): number {
  if (!isReleaseVersion(left) || !isReleaseVersion(right)) throw new VerificationError("Not a release version.");
  const a = left.split("."), b = right.split(".");
  for (let index = 0; index < 3; index++) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

/** An offered installer must itself satisfy the release's minimum. */
export function validateMinimumSupportedVersion(minimum: unknown, version: string): string | undefined {
  if (!isReleaseVersion(version)) throw new VerificationError("The update version is invalid.");
  if (minimum === undefined) return;
  if (!isReleaseVersion(minimum) || compareVersions(minimum, version) > 0) {
    throw new VerificationError("minimumSupportedVersion must be a release version no higher than the update version.");
  }
  return minimum;
}

/** Verify the exact published bytes before interpreting any policy or installer metadata. */
export function verifyManifest(document: unknown, publicKeyPem: string): UpdateManifest {
  const { payload, signature } = (document ?? {}) as { payload?: unknown; signature?: unknown };
  if (typeof payload !== "string" || typeof signature !== "string") throw new VerificationError("The update manifest is malformed.");
  const signed = verify(null, Buffer.from(payload, "utf8"), createPublicKey(publicKeyPem), Buffer.from(signature, "base64"));
  if (!signed) throw new VerificationError("The update manifest signature is invalid.");
  let manifest: Partial<UpdateManifest>;
  try { manifest = JSON.parse(payload) as Partial<UpdateManifest>; }
  catch { throw new VerificationError("The update manifest payload is not JSON."); }
  const { product, version, platform, arch, setup } = manifest ?? {};
  if (product !== "RiA" || platform !== "win32" || arch !== "x64") throw new VerificationError("The update is for another product or platform.");
  if (typeof version !== "string") throw new VerificationError("The update version is invalid.");
  const minimumSupportedVersion = validateMinimumSupportedVersion(manifest.minimumSupportedVersion, version);
  const msi = verifyArtifact(manifest, `RiA-${version}-x64.msi`);
  return { product, version, platform, arch, ...msi,
    ...(minimumSupportedVersion ? { minimumSupportedVersion } : {}),
    ...(setup === undefined ? {} : { setup: verifyArtifact(setup, `RiA-Setup-${version}-x64.exe`) }) };
}

function verifyArtifact(value: unknown, expectedName: string): UpdateArtifact {
  const { filename, bytes, sha256 } = (value ?? {}) as Partial<UpdateArtifact>;
  if (typeof filename !== "string" || filename !== expectedName) throw new VerificationError("The installer name does not match the version.");
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_INSTALLER_BYTES)
    throw new VerificationError("The installer size is invalid.");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new VerificationError("The installer checksum is invalid.");
  return { filename, bytes, sha256 };
}
