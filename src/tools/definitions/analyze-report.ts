import { z } from "zod";

const literal = z.string().min(1).max(120).refine(value => !!value.trim() && !/[\r\n]/.test(value),
  "Use a nonblank literal on one line.");
const conditions = z.array(literal).min(1).max(8).optional();
export const reportAnswerLimit = 256;
const singleLineText = (value: string) => !/[\0\r\n\uD800-\uDFFF]/u.test(value);

export const analyzeReportInput = z.strictObject({
  id: z.string().trim().min(1).max(40),
  operation: z.enum(["count", "distinct", "sum", "select"]),
  records: literal.optional().describe("Nonblank lines by default. Else literal on all records, even excluded."),
  after: literal.optional(),
  before: literal.optional(),
  includeBounds: z.enum(["after", "before", "both"]).optional(),
  where: conditions,
  exclude: conditions,
  previous: conditions,
  next: conditions,
  extract: z.string().min(1).max(240).optional().describe("Rust regex, case-sensitive, no lookaround. Non-overlapping full matches. Default whole lines."),
  retryExtract: z.boolean().optional().describe("Retry this field's rejected pattern."),
  nth: z.number().int().min(-50000).max(50000).optional(),
  equals: literal.refine(singleLineText).optional(),
  splitOn: z.string().min(1).max(32).refine(singleLineText).optional()
    .describe("count + equals only. Split on each character, trim items. Include field separators."),
  verify: z.string().min(1).max(reportAnswerLimit).refine(value => !!value.trim()).optional().describe("Candidate value to check."),
  exactReply: z.boolean().optional().describe("User requires only this value verbatim."),
}).refine(q => !q.retryExtract || !!q.extract, "retryExtract requires the corrected extract pattern.")
  .refine(q => q.nth === undefined || (q.operation === "select" && q.nth !== 0), "nth requires select and starts at 1 or -1.")
  .refine(q => !q.includeBounds || ((q.includeBounds === "before" || !!q.after) && (q.includeBounds === "after" || !!q.before)),
    "includeBounds requires the corresponding after or before markers.")
  .refine(q => !q.splitOn || (!q.extract && q.operation === "count" && q.equals !== undefined),
    "For exact item counts use count with splitOn and equals only. For a field use extract without splitOn.")
  .refine(q => q.equals === undefined || !!q.extract || !!q.splitOn, "equals requires splitOn or extract.")
  .refine(({ splitOn, equals }) => !splitOn || !equals || (equals.trim() === equals && ![...splitOn].some(char => equals.includes(char))),
    "equals must be one trimmed item without separator characters.")
  .refine(q => q.operation !== "sum" || q.equals === undefined, "Filter qualifying rows before summing the numeric field.");

export type ReportAnalysisInput = z.infer<typeof analyzeReportInput>;

export const ANALYZE_REPORT_DESCRIPTION = [
  "Scan a finished report using all requested conditions for each requested part.",
  "after and before exclude unique marker lines unless includeBounds selects them. Filters use case-insensitive literal substrings. where requires all on the target row. exclude drops entire rows on any match. previous/next test immediate neighbors before filtering.",
  "Copy field delimiters (active matches inactive). count rows or matches including repeats. For exact list items use splitOn with case-sensitive equals. For distinct extract only the shared key across all groups. select one value or nth after filtering and extraction (1 first, -1 last). sum one signed decimal per row including any trailing unit.",
].join(" ");
