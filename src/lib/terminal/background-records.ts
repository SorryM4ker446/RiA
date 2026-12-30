import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { backgroundTerminalResultSchema, terminalExcerptCharacters, terminalFileChangesSchema, type BackgroundTerminalOutcome, type TerminalSessionView } from "./schema";

export { backgroundTerminalResultSchema } from "./schema";

/** A completed background process can have a result even if nobody called check or stop. */
export async function readBackgroundTerminalOutcomes(chatId: string, ids: string[], scope?: { grantId: string; grantRevision: string }) {
  const outcomes = new Map<string, BackgroundTerminalOutcome>();
  if (!ids.length) return outcomes;
  const rows = await db.backgroundTerminalCommand.findMany({
    where: { id: { in: ids }, run: { chatId }, ...scope, result: { not: Prisma.DbNull } },
    select: { id: true, command: true, result: true },
  });
  for (const row of rows) {
    const result = backgroundTerminalResultSchema.safeParse(row.result).data;
    if (result) outcomes.set(row.id, { command: row.command, status: result.status, exitCode: result.exitCode, log: result.log, cwd: result.cwd });
  }
  return outcomes;
}

export function backgroundLaunchId(step: { toolName: string | null; output: unknown }) {
  if (step.toolName !== "runTerminalCommand" || !step.output || typeof step.output !== "object") return;
  const { id, status } = step.output as { id?: unknown; status?: unknown };
  if (status === "running") return z.uuid().safeParse(id).data;
}

export async function registerBackgroundCommand(runId: string, grantRevision: string, command: TerminalSessionView) {
  await db.backgroundTerminalCommand.create({ data: {
    id: command.id, runId, grantId: command.grantId, grantRevision,
    command: command.command.slice(0, 200), startedAt: new Date(command.startedAt),
  } });
}

export async function recordBackgroundCommandResult(command: TerminalSessionView) {
  if (command.status === "running" || !command.finishedAt) return;
  const stdout = command.stdout.slice(-terminalExcerptCharacters);
  const stderr = command.stderr.slice(-terminalExcerptCharacters);
  const changes = terminalFileChangesSchema.safeParse(command.fileChanges).data;
  const result: z.infer<typeof backgroundTerminalResultSchema> = {
    status: command.status, exitCode: command.exitCode, finishedAt: command.finishedAt, cwd: command.cwd, shell: command.shell,
    stdout, stderr, outputOmitted: command.truncated || stdout !== command.stdout || stderr !== command.stderr,
    ...(command.log ? { log: command.log } : {}),
    ...(changes ? { fileChanges: changes } : {}),
    ...(command.deliverables ? { deliverables: command.deliverables } : {}),
  };
  await db.backgroundTerminalCommand.updateMany({ where: { id: command.id, result: { equals: Prisma.DbNull } }, data: { result } });
}
