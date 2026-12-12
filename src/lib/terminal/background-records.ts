import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { terminalLogReferenceSchema, type TerminalSessionView } from "./schema";

export const backgroundTerminalResultSchema = z.object({
  status: z.enum(["completed", "failed", "stopped", "timed-out"]),
  exitCode: z.number().int().nullable(),
  finishedAt: z.iso.datetime(),
  stdout: z.string(),
  stderr: z.string(),
  outputOmitted: z.boolean(),
  cwd: z.string().optional(),
  log: terminalLogReferenceSchema.optional(),
});

export type BackgroundTerminalOutcome = Pick<z.infer<typeof backgroundTerminalResultSchema>, "status" | "exitCode" | "log" | "cwd"> & { command: string };

/** A completed background process can have a result even if nobody called check or stop. */
export async function readBackgroundTerminalOutcomes(chatId: string, ids: string[]) {
  const outcomes = new Map<string, BackgroundTerminalOutcome>();
  if (!ids.length) return outcomes;
  const rows = await db.backgroundTerminalCommand.findMany({
    where: { id: { in: ids }, run: { chatId }, result: { not: Prisma.DbNull } },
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
  const stdout = command.stdout.slice(-440);
  const stderr = command.stderr.slice(-440);
  const result: z.infer<typeof backgroundTerminalResultSchema> = {
    status: command.status, exitCode: command.exitCode, finishedAt: command.finishedAt, cwd: command.cwd,
    stdout, stderr, outputOmitted: command.truncated || stdout !== command.stdout || stderr !== command.stderr,
    ...(command.log ? { log: command.log } : {}),
  };
  await db.backgroundTerminalCommand.updateMany({ where: { id: command.id, result: { equals: Prisma.DbNull } }, data: { result } });
}
