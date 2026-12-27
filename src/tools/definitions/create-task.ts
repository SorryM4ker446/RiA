import { createTask as saveTask } from "@/lib/scheduler/jobs";
import type { WriteAccess } from "@/db/checked-write";
import type { CreateTaskInput } from "./inputs";
export type { CreateTaskInput } from "./inputs";

export type CreateTaskOutput = {
  taskId: string;
  title: string;
  prompt: string;
  cron: string | null;
  timeZone: string;
  nextRunAt: string;
  enabled: boolean;
};

/** The user approved this task as it stands, so it is created switched on. */
export async function createTask(input: CreateTaskInput, access?: WriteAccess): Promise<CreateTaskOutput> {
  const task = await saveTask({ kind: "prompt", title: input.title, prompt: input.prompt, enabled: true,
    cron: input.cron ?? null, runAt: input.runAt ?? null, timeZone: input.timeZone }, undefined, access);
  // The tool always names a repeat or a time, so the task has a next run.
  return { taskId: task.id, title: task.title, prompt: task.prompt ?? input.prompt, cron: task.cron, timeZone: task.timeZone, nextRunAt: task.nextRunAt!, enabled: task.enabled };
}
