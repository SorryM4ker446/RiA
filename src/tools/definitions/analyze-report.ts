import { z } from "zod";

const literal = z.string().min(1).max(120).refine(value => !!value.trim() && !/[\r\n]/.test(value));
const conditions = z.array(literal).min(1).max(8).optional();
const singleLineText = (value: string) => !/[\0\r\n\uD800-\uDFFF]/u.test(value);

export const analyzeReportInput = z.strictObject({
  id: z.string().trim().min(1).max(40),
  operation: z.enum(["count", "distinct", "sum", "select"]),
  records: literal.optional().describe("Literal substring shared by every record, even excluded ones. Default nonblank lines."),
  after: literal.optional(),
  before: literal.optional(),
  where: conditions,
  exclude: conditions,
  previous: conditions,
  next: conditions,
  extract: z.string().min(1).max(240).optional().describe("Case-sensitive Rust regex without lookaround. Each full match is a value. Default whole lines."),
  nth: z.number().int().min(-50000).max(50000).optional(),
  equals: literal.refine(singleLineText).optional(),
  splitOn: z.string().min(1).max(32).refine(singleLineText).optional()
    .describe("Count with equals only, no extract. Split on any listed character including label and field separators. Trim items."),
  verify: z.string().min(1).max(256).refine(value => !!value.trim()).optional().describe("Exact proposed reply. Omit if unknown or partial."),
}).refine(q => q.nth === undefined || (q.operation === "select" && q.nth !== 0), "nth requires select and starts at 1 or -1.")
  .refine(q => !q.splitOn || (!q.extract && q.operation === "count" && q.equals !== undefined),
    "For exact item counts use count with splitOn and equals only. For a field use extract without splitOn.")
  .refine(q => q.equals === undefined || !!q.extract || !!q.splitOn, "equals requires splitOn or extract.")
  .refine(({ splitOn, equals }) => !splitOn || !equals || (equals.trim() === equals && ![...splitOn].some(char => equals.includes(char))),
    "equals must be one trimmed item without separator characters.")
  .refine(q => q.operation !== "sum" || q.equals === undefined, "Filter qualifying rows before summing the numeric field.");

export type ReportAnalysisInput = z.infer<typeof analyzeReportInput>;

export const ANALYZE_REPORT_DESCRIPTION = [
  "Scan a finished report if allowed. Inspect unfamiliar records first. Use all requested conditions, never a guessed answer.",
  "after and before exclude unique marker lines. Row filters match literal, case-insensitive substrings. where requires all on one row. exclude drops it on any match. previous/next test immediate neighbors before filtering.",
  "count rows by default. For exact items use equals with splitOn or extract whole items. equals compares exact values including case. distinct counts unique values. For distinct across groups extract the shared key in one scan. select one value or nth in filtered order (1 first, -1 last). sum one complete signed decimal per row with the same unit if present. Reuse matching results.",
].join(" ");
