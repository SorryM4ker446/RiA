import { z } from "zod";
import { isTimeZone, parseCron } from "@/lib/scheduler/cron";

export const createTaskInputSchema = z.strictObject({
  title: z.string().trim().min(1, "title is required").max(120).describe("A short name for the task, as the user would recognise it in a list."),
  prompt: z.string().trim().min(1, "prompt is required").max(20_000).describe("What to do each time the task runs, written as a complete instruction. The run happens later in the task's own conversation, which sees nothing of this one, so include everything it needs."),
  cron: z.string().trim().max(200).refine(value => parseCron(value) !== null, "cron must be five fields: minute hour day-of-month month day-of-week").optional()
    .describe("For a task that repeats: a five-field cron expression read in timeZone, such as \"0 9 * * 1-5\" for 09:00 on weekdays. Leave out for a task that runs once."),
  runAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "runAt must be a local date and time written YYYY-MM-DDTHH:mm").optional()
    .describe("For a task that runs once: the local date and time in timeZone, as YYYY-MM-DDTHH:mm. Leave out for a task that repeats."),
  timeZone: z.string().max(100).refine(isTimeZone, "Invalid IANA time zone").describe("The IANA time zone the schedule is read in, such as Asia/Shanghai."),
}).superRefine((value, context) => {
  if (Boolean(value.cron) === Boolean(value.runAt)) context.addIssue({ code: "custom", message: "Give either cron for a repeating task or runAt for one that runs once", path: ["cron"] });
});

export type CreateTaskInput = z.infer<typeof createTaskInputSchema>;

/**
 * Results when the model does not ask for a number. A quarter of the places go to the
 * paragraphs around the best hits, so at four only three passages were ranked hits, and a
 * fourth-ranked answer was lost; six keeps five.
 */
export const DEFAULT_TOP_K = 6;

export const searchKnowledgeInputSchema = z.strictObject({
  query: z.string().trim().max(2000).min(1, "query is required"),
  topK: z.number().int().min(1).max(8).optional().default(DEFAULT_TOP_K),
});

export type SearchKnowledgeInput = z.infer<typeof searchKnowledgeInputSchema>;

export const webSearchInput = z.strictObject({
  query: z.string().trim().max(2000).min(1).describe("A focused web search query. The independent DeepSeek Search API accepts at most 128 Unicode characters."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Choose a positive result count based on the question's scope. RiA imposes no per-turn result quota; each provider's API limit still applies."),
});

export type WebSearchInput = z.infer<typeof webSearchInput>;
