import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { terminalBuildSummarySchema, terminalLogReferenceSchema, terminalTestSummarySchema, type TerminalSessionView } from "./schema";

export const backgroundTerminalResultSchema = z.object({
  status: z.enum(["completed", "failed", "stopped", "timed-out"]),
  exitCode: z.number().int().nullable(),
  finishedAt: z.iso.datetime(),
  stdout: z.string(),
  stderr: z.string(),
  outputOmitted: z.boolean(),
  log: terminalLogReferenceSchema.optional(),
  testSummary: terminalTestSummarySchema.optional(),
  buildSummary: terminalBuildSummarySchema.optional(),
  outputReportsFailure: z.literal(true).optional(),
});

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
    status: command.status, exitCode: command.exitCode, finishedAt: command.finishedAt,
    stdout, stderr, outputOmitted: command.truncated || stdout !== command.stdout || stderr !== command.stderr,
    ...(command.log ? { log: command.log } : {}),
    ...(command.testSummary ? { testSummary: command.testSummary } : {}),
    ...(command.buildSummary ? { buildSummary: command.buildSummary } : {}),
    ...(command.outputReportsFailure ? { outputReportsFailure: true } : {}),
  };
  await db.backgroundTerminalCommand.updateMany({ where: { id: command.id, result: { equals: Prisma.DbNull } }, data: { result } });
}
