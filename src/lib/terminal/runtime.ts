import { retainDataOperation } from "@/lib/server/data-operations";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { terminalGrant } from "./grant";
import { activeTerminalSessionIds, finishTerminalSession, notices, pruneSessions, sessions, type Session } from "./live-sessions";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { db } from "@/db";
import { executionRefusal } from "@/lib/agent/run-permission";
import { resolveProjectDirectory } from "@/lib/local-files/safe-path";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { LocalFileRefused } from "@/lib/local-files/limits";
import { ApiError } from "@/lib/server/api-error";
import { t, tf } from "@/lib/locale";
import { spawnPowerShell } from "./powershell";
import { resolveTerminalShell, verifyTerminalShell, type TerminalShell } from "./shell";
import { captureFileSnapshot, checkArtifact, compareFileSnapshots } from "./file-changes";
import { findTerminalOutput, openTerminalLog, retainedTerminalLog, type TerminalLogWriter } from "./logs";
import { registerBackgroundCommand, recordBackgroundCommandResult, backgroundTerminalResultSchema } from "./background-records";
import { resolveTerminalEnvironment, type TerminalSources } from "./environment";
import { projectRequirements, toolResolution } from "./tool-resolution";
import { type TerminalWrite, TERMINAL_LIMITS, TERMINAL_UNATTENDED_TIMEOUT_SECONDS, terminalInputSchema, terminalRuntimeAllowed, type TerminalCommandUpdate, type TerminalInput, type TerminalOutputCondition, type TerminalOutputEvidence, type TerminalSessionView } from "./schema";

export { terminalGrant } from "./grant";
export {
  activeTerminalSessionIds, forgetTerminalSessions, stopTerminalCommandsForChat, stopTerminalCommandsForGrant, stopTerminalCommandsForRun,
  prepareBackgroundCommandContext, takeBackgroundCommandContext, type BackgroundNotice,
} from "./live-sessions";

const refuse = (message: string) => new ApiError({ code: "FORBIDDEN", message });

async function resolveCommandDirectory(input: TerminalInput, signal?: AbortSignal) {
  const grant = await terminalGrant(input.grantId);
  const directory = await resolveProjectDirectory(grant, input.cwd ?? ".").catch(error => {
    if (error instanceof LocalFileRefused || (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw refuse(t("server.terminal.workingDirectoryUnavailable"));
    }
    throw error;
  });
  const instructions = await readScopedProjectInstructions(grant, directory.relativePath, signal);
  const instructionsVersion = instructions?.instructionsVersion ?? null;
  if ((input.instructionsVersion ?? null) !== instructionsVersion) throw new ApiError({ code: "CONFLICT",
    message: t("server.terminal.workingDirectoryInstructions"), details: { directory: directory.relativePath } });
  const binding = { ...(input.interactive ? { interactive: true as const } : {}), sessionId: input.binding?.sessionId ?? randomUUID(), grantId: grant.id, revision: grant.updatedAt.toISOString(),
    cwd: directory.absolutePath, workspaceRoot: grant.realPath, directoryIdentity: directory.identity, instructionsVersion };
  const previous = input.binding;
  if (previous && (previous.interactive !== binding.interactive || previous.grantId !== binding.grantId || previous.revision !== binding.revision || previous.cwd !== binding.cwd ||
      (previous.directoryIdentity === undefined ? directory.relativePath !== "." || previous.workspaceRoot !== undefined :
        previous.workspaceRoot !== binding.workspaceRoot || previous.directoryIdentity !== binding.directoryIdentity || previous.instructionsVersion !== binding.instructionsVersion))) {
    throw refuse(t("server.terminal.bindingChangedConfirm"));
  }
  return { grant, binding };
}

async function commandShell(input: TerminalInput, signal?: AbortSignal, expected?: TerminalShell) {
  if (process.platform !== "win32") return;
  const shell = expected ?? await resolveTerminalShell(signal);
  if (input.binding && (input.binding.shell?.id !== shell.id || input.binding.shell.label !== shell.label)) {
    throw refuse(t("server.terminal.shellChanged"));
  }
  await verifyTerminalShell(shell, signal);
  return shell;
}

export async function bindTerminalApproval(input: unknown, signal?: AbortSignal, expected?: TerminalShell) {
  const parsed = terminalInputSchema.parse(input);
  const resolved = await resolveCommandDirectory(parsed, signal);
  const shell = await commandShell(parsed, signal, expected);
  // Pending approvals from before scoped directories retain their original root binding.
  const binding = parsed.binding ?? { ...resolved.binding, ...(shell ? { shell: { id: shell.id, label: shell.label } } : {}) };
  Object.assign(input as object, { ...parsed, binding });
  return { ...parsed, binding };
}

export async function verifyTerminalApproval(raw: unknown, signal?: AbortSignal) {
  const input = terminalInputSchema.parse(raw);
  if (!input.binding) throw refuse(t("server.terminal.notConfirmed"));
  await resolveCommandDirectory(input, signal);
  await commandShell(input, signal);
}

export function getTerminalSession(id: string): TerminalSessionView {
  if (!terminalRuntimeAllowed()) throw refuse(t("server.terminal.desktopOnly"));
  pruneSessions();
  const session = sessions().get(id);
  if (!session) throw new ApiError({ code: "NOT_FOUND", message: t("errors.thisTerminalSessionEndedOrTheServiceRestarted") });
  return { ...session.view };
}

/** The local card can look up the original chat. A tool must supply its own.
 * A saved exit never recreates a session, its input pipe or a stop handle. */
async function recordedExit(id: string, missing: ApiError, source: "card" | { chatId: string }): Promise<TerminalSessionView> {
  const record = await db.backgroundTerminalCommand.findUnique({ where: { id }, include: { run: { select: { chatId: true } } } });
  if (!record) throw missing;
  if (source !== "card" && source.chatId !== record.run.chatId) throw refuse(tf("lib.terminal.notThisConversation", { id }));
  const saved = backgroundTerminalResultSchema.safeParse(record.result).data;
  if (!saved) throw missing;
  const { outputOmitted, log: reference, ...result } = saved;
  const log = reference && await retainedTerminalLog(reference, record);
  const grant = await terminalGrant(record.grantId);
  if (grant.updatedAt.toISOString() !== record.grantRevision) throw refuse(t("server.terminal.bindingChanged"));
  await requireConversationWorkspace(record.run.chatId, grant.id);
  return { ...result, historical: true, exitCode: saved.exitCode, id, grantId: grant.id, cwd: saved.cwd ?? grant.realPath, command: record.command,
    ...(saved.fileChanges?.files.length || saved.deliverables ? { grantRevision: record.grantRevision } : {}),
    ...(saved.cwd && saved.cwd !== grant.realPath ? { workspaceRoot: grant.realPath } : {}), ...(log ? { log } : {}),
    startedAt: record.startedAt.toISOString(), truncated: outputOmitted, background: true,
    shell: saved.shell ?? (process.platform === "win32" ? "Windows PowerShell" : "sh (test)") };
}

export async function terminalCardStatus(id: string): Promise<TerminalSessionView> {
  try { return getTerminalSession(id); }
  catch (error) {
    if (!(error instanceof ApiError) || error.code !== "NOT_FOUND") throw error;
    return recordedExit(id, error, "card");
  }
}

const staleInput = () => new ApiError({ code: "CONFLICT", message: t("server.terminal.inputUnavailable") });

/** The local terminal card is the only writer. Never record the line in a tool
 * call, session snapshot, log, or error. Process output can still echo it. */
export async function writeTerminalSession(id: string, input: TerminalWrite, signal: AbortSignal) {
  getTerminalSession(id);
  const session = sessions().get(id)!;
  if (!session.write) throw staleInput();
  await session.write(input, signal);
  return { ...session.view };
}

export function stopTerminalSession(id: string) {
  getTerminalSession(id);
  sessions().get(id)!.stop();
  return getTerminalSession(id);
}
/** A command of this conversation; another conversation's commands are not reachable from here. */
function ownSession(id: string, chatId: string | null | undefined): Session {
  if (!terminalRuntimeAllowed()) throw refuse(t("server.terminal.desktopOnly"));
  pruneSessions();
  const session = sessions().get(id);
  if (!session) throw new ApiError({ code: "NOT_FOUND", message: tf("lib.terminal.sessionGone", { id }) });
  if ((session.chatId ?? null) !== (chatId ?? null)) throw refuse(tf("lib.terminal.notThisConversation", { id }));
  return session;
}

function waitForProgress(session: Session, revision: number, signal: AbortSignal) {
  if (signal.aborted || session.outputRevision !== revision) return Promise.resolve();
  return new Promise<void>(resolve => {
    function done() {
      session.observers.delete(done);
      signal.removeEventListener("abort", done);
      resolve();
    }
    session.observers.add(done);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function verifySessionGrant(session: Session) {
  const grant = await terminalGrant(session.view.grantId);
  if (grant.updatedAt.toISOString() !== session.grantRevision) throw refuse(t("server.terminal.bindingChanged"));
}

async function waitUntilFinished(session: Session, signal: AbortSignal) {
  while (!session.view.finishedAt && !signal.aborted) await waitForProgress(session, session.outputRevision, signal);
}

function forgetNotice(id: string, chatId?: string | null) {
  if (!chatId) return;
  const left = (notices().get(chatId) ?? []).filter(notice => notice.id !== id);
  if (left.length) notices().set(chatId, left); else notices().delete(chatId);
}

/** The command as it stands, with only the output printed since the last check, which this check takes. */
function takeUpdate(session: Session, outputEvidence?: TerminalOutputEvidence): TerminalCommandUpdate {
  const { stdout, stderr, omittedBytes } = session.unread;
  session.unread = { stdout: "", stderr: "", omittedBytes: 0 };
  if (omittedBytes || Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > TERMINAL_LIMITS.modelOutputBytes) session.modelOutputOmitted = true;
  if (session.view.status !== "running") { session.noticeTaken = true; forgetNotice(session.view.id, session.chatId); }
  const { command: _command, stdout: _stdout, stderr: _stderr, ...view } = session.view;
  const log = session.logReference();
  return { ...view, ...(log ? { log } : {}), newStdout: stdout, newStderr: stderr, ...(omittedBytes ? { omittedBytes } : {}),
    ...(view.fileChanges?.files.length || view.deliverables ? { grantRevision: session.grantRevision } : {}),
    ...(session.modelOutputOmitted ? { modelOutputOmitted: true } : {}), ...(outputEvidence ? { outputEvidence } : {}) };
}

/**
 * What a command printed since the model last looked, and whether it is still
 * running. With `waitSeconds`, waits for it to end first, up to that long, so
 * the model need not poll a build it is waiting on.
 */
export async function checkTerminalCommand(id: string, chatId: string | null | undefined, waitSeconds = 0, signal?: AbortSignal, condition?: TerminalOutputCondition): Promise<TerminalCommandUpdate> {
  signal?.throwIfAborted();
  let session: Session;
  try { session = ownSession(id, chatId); }
  catch (error) {
    if (!chatId || !(error instanceof ApiError) || error.code !== "NOT_FOUND") throw error;
    const { command: _command, ...exit } = await recordedExit(id, error, { chatId });
    signal?.throwIfAborted();
    forgetNotice(id, chatId);
    return { ...exit, newStdout: "", newStderr: "",
      fileChanges: exit.fileChanges ?? { files: [], complete: false },
      ...(exit.truncated ? { modelOutputOmitted: true } : {}),
      ...(condition ? { outputEvidence: { outcome: "unavailable" } } : {}) };
  }
  await verifySessionGrant(session);
  const timeout = waitSeconds > 0 ? AbortSignal.timeout(waitSeconds * 1000) : undefined;
  const active = AbortSignal.any([signal, timeout].filter((item): item is AbortSignal => Boolean(item)));
  let evidence: TerminalOutputEvidence | undefined;
  if (condition) {
    const snapshot = session.logProgress(condition.stream);
    if (!snapshot) evidence = { outcome: "unavailable" };
    else {
      // An immediate check does not chase a live stream. If the command ends
      // during the read, search the final bytes before reporting an exit.
      const progress = () => ({
        bytes: waitSeconds || session.view.finishedAt ? session.logProgress(condition.stream)?.bytes ?? snapshot.bytes : snapshot.bytes,
        ended: !waitSeconds || Boolean(session.view.finishedAt), revision: session.outputRevision,
      });
      try {
        const found = await findTerminalOutput(id, condition, progress, (revision, abort) => waitForProgress(session, revision, abort), active);
        const outcome = timeout?.aborted ? "wait-expired" : session.view.finishedAt
          ? session.logProgress(condition.stream)?.complete ? "exited" : "unavailable" : "pending";
        evidence = found ?? { outcome };
      } catch {
        evidence = { outcome: timeout?.aborted ? "wait-expired" : "unavailable" };
      }
    }
  } else if (timeout) await waitUntilFinished(session, active);
  await verifySessionGrant(session);
  signal?.throwIfAborted();
  return takeUpdate(session, evidence);
}

/** Stops a command of this conversation and reports how it ended, after giving it a moment to. */
export async function stopTerminalCommand(id: string, chatId: string | null | undefined, signal?: AbortSignal) {
  const session = ownSession(id, chatId);
  signal?.throwIfAborted();
  await verifySessionGrant(session);
  signal?.throwIfAborted();
  session.stop();
  await waitUntilFinished(session, AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]));
  await verifySessionGrant(session);
  signal?.throwIfAborted();
  return takeUpdate(session);
}

export function terminalEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Inherit executable discovery and development-tool locations, rather than
  // the service's credentials, Node preload options or production-only mode.
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|HOME|LANG|LC_ALL|PSMODULEPATH|INCLUDE|LIB|LIBPATH|VCINSTALLDIR|VCTOOLSINSTALLDIR|WINDOWSSDKDIR|WINDOWSSDKVERSION|GOROOT|GOPATH|GOBIN|GOCACHE|GOMODCACHE|GOENV|GOWORK|GOTOOLCHAIN|PYTHONHOME|PYTHONPATH|PYTHONIOENCODING|PYTHONUTF8|PYTHONNOUSERSITE|VIRTUAL_ENV|CONDA_PREFIX|CONDA_DEFAULT_ENV|CONDA_EXE|PYENV_ROOT|PYENV_HOME|PYENV_VERSION|NODE_PATH|NODE_EXTRA_CA_CERTS|NVM_HOME|NVM_SYMLINK|VOLTA_HOME|NPM_CONFIG_PREFIX|NPM_CONFIG_CACHE|COREPACK_HOME|JAVA_HOME|JDK_HOME|DOTNET_ROOT|DOTNET_ROOT_X64|CARGO_HOME|RUSTUP_HOME|RUSTUP_TOOLCHAIN)$/i;
  // Next augments ProcessEnv with a required NODE_ENV for its own service;
  // an ordinary child process can correctly omit it.
  return Object.fromEntries(Object.entries(environment).filter(([key, value]) => allowed.test(key) && value !== undefined)) as NodeJS.ProcessEnv;
}

/**
 * Runs one approved command. `unattended` is a run nobody is watching (a
 * scheduled task): a command that names no time of its own is stopped after
 * TERMINAL_UNATTENDED_TIMEOUT_SECONDS there, since no one can stop it by hand.
 */
export async function runTerminalCommand(raw: TerminalInput, signal?: AbortSignal, runId?: string | null, options: {
  unattended?: boolean; chatId?: string | null; subagentId?: string;
  verifyWorkspaceTarget?: () => Promise<void>; canStartStep?: () => Promise<boolean>;
} = {}): Promise<TerminalSessionView> {
  const input = terminalInputSchema.parse(raw);
  const binding = input.binding;
  if (!binding || binding.grantId !== input.grantId) throw refuse(t("server.terminal.notConfirmed"));
  pruneSessions(true);
  if (sessions().has(binding.sessionId)) throw new ApiError({ code: "CONFLICT", message: t("errors.thisTerminalCommandAlreadyRanSubmitANew") });
  let child: ChildProcess | undefined;
  let stopPowerShell: (() => void) | undefined;
  let stopping: "stopped" | "timed-out" | null = null;
  const timeoutSeconds = input.timeoutSeconds ?? (options.unattended ? TERMINAL_UNATTENDED_TIMEOUT_SECONDS : undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let logWriter: TerminalLogWriter | null = null, logOpening: Promise<void> | null = null;
  // Close the log once, after the last output is appended, whatever the outcome.
  const closeLog = async (finished: boolean) => {
    await logOpening;
    if (logWriter) { view.log = await logWriter.close(finished).catch(() => ({ ...logWriter!.reference(), complete: false })); logWriter = null; }
  };
  if (input.interactive && (options.unattended || !options.chatId)) throw refuse(t("server.terminal.interactiveChat"));
  const background = input.runInBackground === true || !!input.interactive;
  let backgroundRecorded = false;
  const view: TerminalSessionView = { id: binding.sessionId, grantId: input.grantId, command: input.command, cwd: binding.cwd, shell: process.platform === "win32" ? binding.shell?.label ?? "PowerShell" : "sh (test)", status: "running", stdout: "", stderr: "", truncated: false, exitCode: null, startedAt: new Date().toISOString(), finishedAt: null, ...(timeoutSeconds ? { timeoutSeconds } : {}) };
  const finishBeforeLaunch = async () => {
    await closeLog(false);
    view.status = stopping ?? "stopped";
  };
  // Resolved once the process exists: a background command is handed back from there on.
  let started!: () => void;
  const spawned = new Promise<void>(resolve => { started = resolve; });
  const closeInput = () => {
    delete session.write;
    if (view.stdin) view.stdin = { revision: view.stdin.revision, state: "closed" };
  };
  const stop = (reason: "stopped" | "timed-out" = "stopped") => {
    if (view.status !== "running" || stopping) return;
    stopping = reason;
    closeInput();
    if (!child?.pid) return;
    if (stopPowerShell) stopPowerShell();
    else { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } }
  };
  const session: Session = { view, stop, runId, chatId: options.chatId ?? null, done: Promise.resolve(), unread: { stdout: "", stderr: "", omittedBytes: 0 },
    grantRevision: binding.revision, outputRevision: 0, observers: new Set(),
    logProgress: stream => logWriter?.progress(stream) ?? (view.log ? { bytes: view.log[`${stream}Bytes`], complete: view.log.complete } : undefined),
    logReference: () => view.log ?? (logWriter ? { ...logWriter.reference(), complete: false } : undefined) };
  const notifyProgress = () => {
    session.outputRevision++;
    for (const observer of session.observers) observer();
  };
  const openLog = (stdout: string, stderr: string) => openTerminalLog({ id: view.id, grantId: input.grantId, runId, cwd: binding.cwd,
    stdout, stderr, active: activeTerminalSessionIds(), onProgress: notifyProgress });
  const release = retainDataOperation("terminal");
  sessions().set(view.id, session);
  const abort = () => stop();
  signal?.addEventListener("abort", abort, { once: true });
  const execute = async (): Promise<void> => { try {
    if (signal?.aborted) return await finishBeforeLaunch();
    const { grant } = await resolveCommandDirectory(input, signal);
    const shell = await commandShell(input, signal);
    if (grant.realPath !== binding.cwd) view.workspaceRoot = grant.realPath;
    const canStart = options.canStartStep ?? (async () => !runId ||
      (await executionRefusal({ runId, chatId: options.chatId, subagentId: options.subagentId })) === null);
    if (!options.canStartStep && !await canStart()) return await finishBeforeLaunch();
    if (signal?.aborted || stopping) return await finishBeforeLaunch();
    const beforeFiles = await captureFileSnapshot(grant.realPath, input.verifyFile);
    if (signal?.aborted || stopping) return await finishBeforeLaunch();
    if (background && runId) {
      await registerBackgroundCommand(runId, binding.revision, view);
      backgroundRecorded = true;
    }
    let env = terminalEnvironment();
    let sources: TerminalSources | undefined;
    const inspection = input.inspectTool;
    if (inspection && !shell) throw refuse(t("server.terminal.desktopOnly"));
    if (shell) {
      await verifyTerminalShell(shell, signal);
      env = await resolveTerminalEnvironment(shell.path, env, signal, inspection ? observed => { sources = observed; } : undefined);
    }
    if (signal?.aborted || stopping) return await finishBeforeLaunch();
    if (background) logWriter = await openLog("", "").catch(() => null);
    if (signal?.aborted || stopping) return await finishBeforeLaunch();
    // A Windows command uses a pipe to avoid command-line length limits.
    // An interactive launch leaves the same pipe open for line input.
    await resolveCommandDirectory(input, signal);
    await options.verifyWorkspaceTarget?.();
    if (input.interactive) await requireConversationWorkspace(options.chatId, input.grantId);
    if (shell) await verifyTerminalShell(shell, signal);
    if (!await canStart()) return await finishBeforeLaunch();
    if (signal?.aborted || stopping) return await finishBeforeLaunch();
    if (shell) {
      const launched = spawnPowerShell(shell.path, { cwd: binding.cwd, env },
        input.interactive ? Buffer.byteLength(input.command) : undefined, shell);
      child = launched.child;
      stopPowerShell = launched.stop;
    } else {
      child = spawn("/bin/sh", input.interactive ? ["-c", input.command] : ["-s"],
        { cwd: binding.cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    }
    // Counted from the start of the command itself, not from the folder snapshot before it.
    if (timeoutSeconds) timer = setTimeout(() => stop("timed-out"), timeoutSeconds * 1000);
    // A returned ChildProcess can still fail to start. Keep cancellation with
    // the caller until the OS confirms launch, then let the command outlive it.
    if (background) child.once("spawn", () => {
      if (stopping) return;
      signal?.removeEventListener("abort", abort);
      view.background = true;
      started();
    });
    if (process.platform !== "win32") child.once("exit", () => {
      // The test shell must not leave background children holding output pipes.
      try { process.kill(-child!.pid!, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error("terminal.cleanup.failed"); }
    });
    // Keep the beginning and the most recent end of each stream in memory: the
    // end is where builds and test runners report their outcome. Once output is
    // more than the model is sent of it, a log keeps all of it for reading back on demand.
    const headLimit = TERMINAL_LIMITS.outputBytes - 2 * TERMINAL_LIMITS.tailBytes;
    let headBytes = 0, seenBytes = 0, logRequested = background;
    const captured = { stdout: { head: "", tail: Buffer.alloc(0), omitted: 0 }, stderr: { head: "", tail: Buffer.alloc(0), omitted: 0 } };
    let pending: { field: "stdout" | "stderr"; text: string }[] | null = null;
    const render = (field: "stdout" | "stderr") => {
      const { head, tail, omitted } = captured[field];
      if (!omitted) return head;
      let start = 0;
      while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
      const shown = tail.subarray(start);
      const gap = omitted - shown.length;
      return head + (gap > 0 ? `\n… [${gap} bytes omitted from this capture] …\n` : "") + shown.toString("utf8");
    };
    const append = (field: "stdout" | "stderr", text: string) => {
      const clean = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
      if (!clean) return;
      if (logWriter) logWriter.write(field, clean);
      else pending?.push({ field, text: clean });
      const bytes = Buffer.from(clean);
      const selected = bytes.subarray(0, Math.max(0, headLimit - headBytes));
      const decoder = new StringDecoder("utf8");
      const headText = decoder.write(selected);
      const headUsed = Buffer.byteLength(headText);
      if (headUsed < bytes.length) view.truncated = true;
      if (!logRequested && seenBytes + bytes.length > TERMINAL_LIMITS.modelOutputBytes) {
        logRequested = true;
        // Everything before this chunk is still whole in the heads (the model's share is smaller than the capture),
        // so the log starts complete with them, and this chunk follows.
        pending = [{ field, text: clean }];
        const snapshot = { stdout: captured.stdout.head, stderr: captured.stderr.head };
        logOpening = openLog(snapshot.stdout, snapshot.stderr).then(writer => {
          for (const item of pending ?? []) writer?.write(item.field, item.text);
          pending = null;
          logWriter = writer;
        }, () => { pending = null; });
      }
      captured[field].head += headText;
      headBytes += headUsed;
      seenBytes += bytes.length;
      const rest = bytes.subarray(headUsed);
      if (rest.length) {
        // Close the head, even with a few bytes left before a split character,
        // so later output can never be placed ahead of output already in a tail.
        headBytes = headLimit;
        captured[field].omitted += rest.length;
        const tail = Buffer.concat([captured[field].tail, rest]);
        captured[field].tail = tail.subarray(Math.max(0, tail.length - TERMINAL_LIMITS.tailBytes));
      }
      view[field] = render(field);
      // What the model has not seen yet, kept to the same size as the capture's head.
      const unread = session.unread;
      unread[field] += clean;
      const excess = Buffer.byteLength(unread[field]) - headLimit;
      if (excess > 0) {
        const kept = Buffer.from(unread[field]).subarray(excess);
        let start = 0;
        while (start < kept.length && (kept[start] & 0xc0) === 0x80) start++;
        unread[field] = kept.subarray(start).toString("utf8");
        unread.omittedBytes += excess + start;
      }
    };
    const stdout = new StringDecoder("utf8"), stderr = new StringDecoder("utf8");
    child.stdout!.on("data", data => append("stdout", stdout.write(data)));
    child.stderr!.on("data", data => append("stderr", stderr.write(data)));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      // On a launch or pipe failure the process may still be writing. Only
      // close establishes that the child and its stdio have both finished.
      let failure: Error | undefined;
      child!.once("error", error => { failure = error; });
      child!.once("close", code => failure ? reject(failure) : resolve(code));
      const pipe = child!.stdin!;
      pipe.on("error", error => {
        // Programs may close their input and continue to produce output.
        if (input.interactive) closeInput();
        else if (!stopping) { failure = error; stop(); }
      });
      if (!input.interactive) {
        pipe.end(input.command, "utf8");
        return;
      }
      child!.once("exit", closeInput);
      pipe.once("close", closeInput);
      if (process.platform === "win32") pipe.write(input.command, "utf8");
      view.stdin = { state: "open", revision: 0 };
      session.write = async ({ revision, line }, request) => {
        await resolveCommandDirectory(input, request);
        await requireConversationWorkspace(options.chatId, input.grantId);
        request.throwIfAborted();
        // Check and claim synchronously after the last await. A stale card or
        // duplicated request cannot submit the same answer twice.
        if (stopping || !pipe.writable || view.stdin?.state !== "open" || view.stdin.revision !== revision) throw staleInput();
        view.stdin = { state: "sending", revision: revision + 1 };
        if (line === null) {
          closeInput();
          pipe.end();
        } else {
          // Keep at most one outstanding write even if the process stops reading.
          pipe.write(line + "\n", "utf8", error => {
            if (error) closeInput();
            else if (view.stdin?.state === "sending") view.stdin = { revision: revision + 1, state: "open" };
          });
        }
      };
    });
    append("stdout", stdout.end()); append("stderr", stderr.end());
    view.exitCode = exitCode;
    view.status = stopping ?? (exitCode === 0 ? "completed" : "failed");
    await closeLog(true);
    try {
      const currentGrant = await db.directoryGrant.findUnique({ where: { id: input.grantId } });
      if (currentGrant && !currentGrant.revokedAt && currentGrant.updatedAt.toISOString() === binding.revision) {
        const afterFiles = await captureFileSnapshot(grant.realPath, input.verifyFile);
        view.fileChanges = compareFileSnapshots(beforeFiles, afterFiles);
        if (input.verifyFile) {
          await resolveCommandDirectory(input, signal);
          await options.verifyWorkspaceTarget?.();
          signal?.throwIfAborted();
          if (!stopping) view.fileCheck = checkArtifact(input.verifyFile, beforeFiles, afterFiles, view);
        }
      } else view.fileChanges = { files: [], complete: false };
    } catch {
      // Missing change observations must not overwrite the command's actual result.
      view.fileChanges = { files: [], complete: false };
    }
    if (input.verifyFile && !view.fileCheck) view.fileCheck = { path: input.verifyFile, status: "unavailable" };
    // The final snapshot may take time. Only publish inspection details once
    // the workspace is still current after both the snapshot and the reads.
    if (inspection && sources && view.status === "completed" && !view.truncated) {
      await resolveCommandDirectory(input, signal);
      await options.verifyWorkspaceTarget?.();
      const requirements = await projectRequirements(grant.realPath, binding.cwd, inspection, signal);
      const resolution = await toolResolution(inspection, view.stdout, env, sources, requirements, signal);
      await resolveCommandDirectory(input, signal);
      await options.verifyWorkspaceTarget?.();
      signal?.throwIfAborted();
      if (!stopping) view.toolResolution = resolution;
    }
  } catch (error) {
    if (!child && (signal?.aborted || stopping)) return await finishBeforeLaunch();
    view.status = stopping ?? "failed";
    await closeLog(false);
    throw error;
  } finally {
    closeInput();
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (view.status === "running") view.status = stopping ?? "failed";
    if (background && input.deliverables) view.deliverables = input.deliverables;
    // Until the result is saved, checks need the live session and pruning must keep it.
    const finishedAt = new Date().toISOString();
    if (backgroundRecorded) {
      await recordBackgroundCommandResult({ ...view, finishedAt }).catch(() => {
        console.error("terminal.background.result.save.failed");
      });
    }
    finishTerminalSession(session, finishedAt);
    notifyProgress();
  } };
  const finished = execute().finally(release).then(() => ({ ...view }));
  session.done = finished.then(() => undefined, () => undefined);
  if (!background) return finished;
  // A command that fails or ends before it is under way reports that, as a foreground one would.
  const ended = await Promise.race([spawned.then(() => null), finished]);
  if (ended) return ended;
  const log = session.logReference();
  return { ...view, ...(log ? { log } : {}) };
}
