import { requiredFiles } from "@/lib/project-files/inputs/file";
import { workspacePathKey } from "@/lib/project-files/relative-name";
import { terminalSnapshotTime, workspaceEditStart, workspaceFileKey } from "@/lib/terminal/file-change-summary";

type Fields = Record<string, unknown>;
const fields = (item: unknown): Fields => item && typeof item === "object" ? item as Fields : {};
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;
type Version = {
  hash: unknown; bytes: unknown; revision: unknown; producerAt?: number; deleted: boolean; checked?: boolean;
  // Incidental changes have an observation time but no corresponding write request.
  writeStartedAt?: number;
  editOnly?: boolean; incidental?: boolean;
};

// A dedicated edit is its own receipt until a later read contradicts it.
const verified = (version: Version) => version.checked ?? version.editOnly;
const produced = (version: Version, after = -Infinity) =>
  !version.deleted && typeof version.revision === "string" && typeof version.hash === "string" &&
  Number.isFinite(version.producerAt) && (version.writeStartedAt ?? -Infinity) > after;

/** Per-reply observations, never a substitute for an independent functional
 * check. A later write to just one target invalidates that target's receipt. */
export class TerminalArtifacts {
  private readonly roots = new Map<unknown, string>();
  private readonly launches = new Map<string, { binding: Fields; outputs?: Set<string> }>();
  private readonly versions = new Map<string, Version>();
  private readonly missingChecks = new Set<string>();
  private readonly required = new Map<string, { revision: string; missingAt?: number }>();
  private uncertain = false;

  get pending() {
    if (this.uncertain || this.missingChecks.size) return true;
    for (const [key, { revision, missingAt }] of this.required) {
      const version = this.versions.get(key);
      if (!version?.checked || version.revision !== revision || !produced(version, missingAt)) return true;
    }
    for (const version of this.versions.values()) if (!version.incidental && !verified(version)) return true;
    return false;
  }

  // A plan can name work that still needs evidence. Reading an unrelated
  // file or validating an existing file cannot supply a missing producer.
  supports({ grantId, paths }: { grantId: string; paths: string[] }) {
    return paths.every(path => {
      const version = this.versions.get(this.key(grantId, workspacePathKey(path)));
      return version && produced(version) && verified(version);
    });
  }

  private key(grant: unknown, path: string) {
    return JSON.stringify([grant, workspaceFileKey(this.roots.get(grant), path)]);
  }

  private targets(paths: unknown, grant: unknown, revision: unknown) {
    if (paths === undefined) return;
    const parsed = requiredFiles.safeParse(paths).data;
    if (!parsed || typeof grant !== "string" || !grant || typeof revision !== "string" || !revision) {
      this.uncertain = true;
      return;
    }
    const outputs = new Set(parsed.map(path => this.key(grant, workspacePathKey(path))));
    for (const key of outputs) {
      const prior = this.required.get(key);
      if (!prior) this.required.set(key, { revision });
      else if (prior.revision !== revision) this.uncertain = true;
    }
    return outputs;
  }

  launch(input: unknown, output: Fields) {
    const request = fields(input);
    const binding = fields(request.binding);
    const paths = request.deliverables;
    if (typeof output.id === "string" && binding.sessionId === output.id && !this.launches.has(output.id)) {
      const root = output.workspaceRoot ?? output.cwd;
      if (binding.grantId === output.grantId && typeof root === "string") this.roots.set(output.grantId, root);
      const sameGrant = binding.grantId === request.grantId && binding.grantId === output.grantId;
      const outputs = this.targets(paths, sameGrant ? binding.grantId : undefined, binding.revision);
      this.launches.set(output.id, { binding, outputs });
    } else if (paths !== undefined) this.uncertain = true;
  }

  terminal(input: unknown, result: Fields, completed: boolean) {
    const request = fields(input);
    const grant = result.grantId ?? request.grantId;
    const root = result.workspaceRoot ?? result.cwd;
    if (typeof root === "string") this.roots.set(grant, root);
    const launch = typeof result.id === "string" ? this.launches.get(result.id) : undefined;
    const binding = launch?.binding;
    // Checks of a command from a previous reply carry its original revision
    // even after a restart. A validator still needs its own launch binding.
    const checking = typeof request.id === "string" && request.id === result.id;
    const revision = binding?.grantId === grant ? binding?.revision :
      !binding && checking ? result.grantRevision : undefined;
    const startedAt = time(result.startedAt);
    const finishedAt = terminalSnapshotTime(result);
    const changes = fields(result.fileChanges);
    // The launch can belong to an earlier reply. Only the matching session's
    // exit receipt can carry its declared outputs forward.
    const outputs = launch ? launch.outputs : this.targets(result.deliverables, checking ? result.grantId : undefined, revision);
    if (outputs && (changes.complete !== true || !Number.isFinite(finishedAt) || !revision ||
      (result.grantRevision !== undefined && result.grantRevision !== revision))) this.uncertain = true;
    if (typeof request.verifyFile === "string") {
      const path = workspacePathKey(request.verifyFile);
      const check = fields(result.fileCheck);
      const sameTarget = typeof check.path === "string" && (check.path === path ||
        (typeof root === "string" && /^[a-z]:[\\/]/i.test(root) && check.path.toLowerCase() === path.toLowerCase()));
      const key = this.key(grant, sameTarget && typeof check.path === "string" ? check.path : path);
      const previous = this.versions.get(key);
      // A foreground validator names one file in the same workspace. Both
      // snapshots must surround this check, after the producer has finished.
      const matched = completed && result.status === "completed" && result.exitCode === 0 &&
        result.truncated === false && changes.complete === true && check.status === "matched" && sameTarget &&
        typeof check.hash === "string" && /^[a-f0-9]{16}$/.test(check.hash) &&
        typeof check.bytes === "number" && check.bytes > 0 && typeof grant === "string" && grant === request.grantId &&
        binding && typeof revision === "string" && startedAt <= finishedAt &&
        (!previous || (!previous.deleted && previous.revision === revision &&
          previous.hash === check.hash && previous.bytes === check.bytes &&
          (previous.producerAt === undefined || previous.producerAt <= startedAt)));
      const attempt = JSON.stringify([key, revision]);
      if (matched) {
        this.missingChecks.delete(attempt);
        if (previous) previous.checked = true;
        else this.versions.set(key, { hash: check.hash, bytes: check.bytes, revision, deleted: false, checked: true });
      } else this.missingChecks.add(attempt);
    }
    if (Array.isArray(changes.files)) for (const raw of changes.files) {
      const file = fields(raw), after = fields(file.after);
      if (typeof file.path !== "string") continue;
      const key = this.key(grant, file.path);
      const named = typeof after.hash === "string" && outputs?.delete(key);
      const previous = this.versions.get(key);
      // A process can be observed late. Compare producer times only: a
      // standalone check cannot suppress a subsequently reported write.
      if (previous && previous.revision === revision &&
        previous.producerAt !== undefined && previous.producerAt > finishedAt) {
        previous.editOnly = false;
        continue;
      }
      // Keep the full snapshot for later writes and the activity view.
      // Only a complete, scoped observation can identify incidental changes.
      const incidental = !!outputs && !named && (!previous || previous.incidental)
        && file.after !== null && typeof after.hash === "string";
      this.versions.set(key, {
        hash: after.hash, bytes: after.bytes, revision, producerAt: finishedAt, deleted: file.after === null, checked: false,
        writeStartedAt: !outputs || named ? startedAt : undefined, incidental,
      });
    }
    // An earlier or overlapping write cannot cover a missing output. A later
    // retry can, even when this exit was observed after the retry's receipt.
    if (outputs) for (const key of outputs) {
      const target = this.required.get(key)!;
      target.missingAt = Math.max(target.missingAt ?? -Infinity, finishedAt);
    }
  }

  edit(input: unknown, result: Fields) {
    const files = fields(result.fileChanges).files;
    if (!Array.isArray(files)) return;
    for (const raw of files) {
      const file = fields(raw);
      if (typeof file.path !== "string") continue;
      // For a move across the workspace boundary the single-file grant is
      // distinct from the workspace grant, and paths are relative to each end.
      const grant = file.workspaceId ?? file.grantId ?? result.grantId ?? fields(input).grantId;
      const start = workspaceEditStart(input, result, file);
      if (start && typeof result.cwd === "string") this.roots.set(grant, result.cwd);
      const key = this.key(grant, typeof file.cwd === "string" ? workspaceFileKey(file.cwd, file.path) : file.path);
      const previous = this.versions.get(key);
      // A background command's first exit receipt can arrive after both
      // the edit and its read. Keep this version without requiring a check
      // for a dedicated edit alone.
      if (!previous && !start) continue;
      const original = previous?.editOnly ? undefined : previous?.revision;
      const revision = original ?? start?.revision ?? previous?.revision;
      const sameGrant = !start || (start.revision === revision && start.grantId === grant);
      const newer = start && sameGrant &&
        (previous?.producerAt === undefined || start.startedAt > previous.producerAt);
      const after = fields(file.after);
      // Do not bind a replacement made under a new authorization to an
      // older producer's read or validator.
      const hash = after.hash ?? (result.path === file.path ? result.hash : undefined);
      this.versions.set(key, {
        hash: sameGrant ? hash : undefined, bytes: after.bytes,
        revision, producerAt: newer ? start.startedAt : previous?.producerAt,
        writeStartedAt: newer ? start.startedAt : undefined,
        editOnly: !previous || previous.editOnly, deleted: file.after === null,
      });
    }
  }

  read(input: unknown, result: Fields) {
    const grant = result.grantId ?? fields(input).grantId;
    const media = result.kind === "local-file-image" || result.kind === "local-file-document";
    const path = media && (!this.roots.has(grant) || typeof result.path !== "string") ? fields(input).path : result.path;
    if (typeof path !== "string") return;
    const version = this.versions.get(this.key(grant, path));
    if (!version || version.deleted) return;
    // Only legacy observations without a binding or a digest use path alone.
    const sameContent = typeof version.hash === "string" && version.hash === (result.sourceHash ?? result.hash);
    version.checked = version.revision === undefined
      ? version.hash === undefined || sameContent
      : sameContent && version.revision === result.grantRevision;
  }
}
