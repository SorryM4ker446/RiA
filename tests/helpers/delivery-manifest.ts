import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const names = ["source", "tasks", "checker", "observer", "build"] as const;
export type DeliveryGroup = typeof names[number];
type Inputs = Record<DeliveryGroup, readonly string[]>;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const file = z.strictObject({ path: z.string().min(1), bytes: z.int().nonnegative(), sha256: hash, normalizedSha256: hash });
const group = z.strictObject({ files: z.array(file), missing: z.array(z.string()), sha256: hash });
const manifest = z.strictObject({ version: z.literal(1), groups: z.record(z.enum(names), group), sha256: hash });
export type DeliveryManifest = z.infer<typeof manifest>;
type Entry = z.infer<typeof file>;
const sha = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const groupHash = (files: Entry[], missing: string[]) => sha(JSON.stringify([
  files.map(row => [row.path, row.bytes, row.sha256, row.normalizedSha256]), missing,
]));
const summary = (groups: DeliveryManifest["groups"]) => sha(JSON.stringify(names.map(name => [name, groups[name].sha256])));

// Only checkout text can differ by CRLF. Preserve raw hashes even there.
// Generated task data and packaged runtime files have byte-level contracts.
function checkoutText(name: DeliveryGroup, path: string) {
  return name !== "build" && (/\.[cm]?[jt]sx?$/i.test(path) ||
    name !== "tasks" && /\.(json|css|md|prisma|sql|ya?ml|html|svg|txt)$/i.test(path));
}

async function fingerprint(root: string, name: DeliveryGroup, path: string): Promise<Entry> {
  const handle = await open(join(root, path), "r");
  try {
    const before = await handle.stat({ bigint: true });
    const raw = createHash("sha256");
    let normalized: string | undefined;
    if (checkoutText(name, path) && before.size <= 16 * 1024 * 1024) {
      const bytes = await handle.readFile();
      raw.update(bytes);
      if (!bytes.includes(0) && isUtf8(bytes)) normalized = sha(bytes.toString("utf8").replace(/\r\n/g, "\n"));
    } else {
      for await (const chunk of handle.createReadStream({ autoClose: false })) raw.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) {
      throw new Error("Delivery input changed during capture: " + path);
    }
    const sha256 = raw.digest("hex");
    return { path, bytes: Number(before.size), sha256, normalizedSha256: normalized ?? sha256 };
  } finally { await handle.close(); }
}

function relativePath(input: string) {
  const path = input.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (path.split("/").some(part => !part || part === "." || part === ".." || /[:\0]/.test(part))) {
    throw new Error("Select explicit relative delivery paths");
  }
  return path;
}

const privatePath = /(?:^|\/)(?:\.env[^/]*|\.git|generated-videos)(?:\/|$)|^(?:node_modules|\.desktop-data)(?:\/|$)/i;
async function metadata(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function capture(root: string, name: DeliveryGroup, selected: readonly string[]) {
  const paths = new Set<string>(), missing: string[] = [];
  async function visit(path: string) {
    if (privatePath.test(path)) return;
    const info = await metadata(join(root, path));
    if (!info) missing.push(path);
    else if (info.isFile()) paths.add(path);
    else if (info.isDirectory()) {
      for (const child of await readdir(join(root, path))) await visit(relativePath(path + "/" + child));
    } else throw new Error("Unexpected link or special delivery input: " + path);
  }
  for (const entry of new Set(selected.map(relativePath))) {
    if (privatePath.test(entry)) continue;
    const parts = entry.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = await metadata(join(root, ...parts.slice(0, i)));
      if (parent?.isSymbolicLink()) throw new Error("Delivery paths cannot cross symbolic links");
    }
    await visit(entry);
  }
  const files: Entry[] = [], sorted = [...paths].sort();
  for (let i = 0; i < sorted.length; i += 12) {
    files.push(...await Promise.all(sorted.slice(i, i + 12).map(path => fingerprint(root, name, path))));
  }
  missing.sort();
  return { files, missing, sha256: groupHash(files, missing) };
}

/** Select directories on both sides so files withdrawn from the source remain detectable in the copy. */
export async function deliveryManifest(root: string, inputs: Inputs): Promise<DeliveryManifest> {
  const groups = {} as DeliveryManifest["groups"];
  for (const name of names) groups[name] = await capture(root, name, inputs[name]);
  return { version: 1, groups, sha256: summary(groups) };
}

function verified(input: unknown) {
  const result = manifest.safeParse(input);
  if (!result.success) return;
  const { groups, sha256 } = result.data;
  if (summary(groups) !== sha256) return;
  for (const name of names) {
    const { files, missing, sha256 } = groups[name];
    if (groupHash(files, missing) !== sha256 || files.some((row, i) => i && files[i - 1].path >= row.path)) return;
  }
  return groups;
}

export function compareDeliveryManifests(expected: unknown, actual: unknown, groups: readonly DeliveryGroup[] = names) {
  const left = verified(expected), right = verified(actual);
  const differences: string[] = [];
  if (!left || !right || !groups.length) return { status: "unknown" as const, differences: ["Incomplete delivery manifest"] };
  const incomplete: string[] = [];
  for (const name of groups) {
    const before = left[name], after = right[name];
    if (!before.files.length || !after.files.length) incomplete.push(name + " empty");
    for (const path of new Set([...before.missing, ...after.missing])) incomplete.push(name + " missing " + path);
    const previous = new Map(before.files.map(row => [row.path, row.normalizedSha256]));
    for (const row of after.files) {
      if (!previous.has(row.path)) differences.push(name + " added " + row.path);
      else if (previous.get(row.path) !== row.normalizedSha256) differences.push(name + " changed " + row.path);
      previous.delete(row.path);
    }
    for (const path of previous.keys()) differences.push(name + " removed " + path);
  }
  if (differences.length) return { status: "mismatch" as const, differences };
  return incomplete.length ? { status: "unknown" as const, differences: incomplete } : { status: "match" as const, differences };
}

export function requireDeliveryMatch(expected: unknown, actual: unknown, groups: readonly DeliveryGroup[] = names) {
  const comparison = compareDeliveryManifests(expected, actual, groups);
  if (comparison.status !== "match") throw new Error("Delivery baseline " + comparison.status + " — " + comparison.differences.join(", "));
}
