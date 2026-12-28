import { z } from "zod";

const literal = z.string().min(1).max(120).refine(value => !!value.trim() && !/[\r\n]/.test(value));
const conditions = z.array(literal).min(1).max(8).optional();
const singleLineText = (value: string) => !/[\0\r\n\uD800-\uDFFF]/u.test(value);

export const analyzeReportInput = z.strictObject({
  id: z.string().trim().min(1).max(40),
  operation: z.enum(["count", "distinct", "sum", "select"]),
  records: literal.optional().describe("Literal shared by all records, even excluded ones. Default nonblank lines."),
  after: literal.optional(),
  before: literal.optional(),
  includeBounds: z.enum(["after", "before", "both"]).optional(),
  where: conditions,
  exclude: conditions,
  previous: conditions,
  next: conditions,
  extract: z.string().min(1).max(240).optional().describe("Case-sensitive Rust regex, no lookaround. Each non-overlapping full match supplies a value, even with captures. Default whole lines."),
  nth: z.number().int().min(-50000).max(50000).optional(),
  equals: literal.refine(singleLineText).optional(),
  splitOn: z.string().min(1).max(32).refine(singleLineText).optional()
    .describe("count + equals only, no extract. Split on each listed character including field separators. Trim items."),
  verify: z.string().min(1).max(256).refine(value => !!value.trim()).optional().describe("Exact single-value reply. Omit for partial or combined answers."),
}).refine(q => q.nth === undefined || (q.operation === "select" && q.nth !== 0), "nth requires select and starts at 1 or -1.")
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
  "Scan a finished report if allowed. Inspect unfamiliar rows. Use all requested conditions, never a guess.",
  "after and before exclude unique marker lines unless includeBounds selects them. Filters use case-insensitive literal substrings. where requires all on the target row. exclude drops entire rows on any match. previous/next test immediate neighbors before filtering.",
  "count rows or matches including repeats. For exact list items use splitOn with case-sensitive equals. For distinct values extract only the shared key across all groups. select one value or nth after filtering and extraction (1 first, -1 last). sum one signed decimal per row in the same unit.",
].join(" ");
