import { z } from "zod";
import { reportWithHeldActions } from "@/lib/agents/report-status";

const MAX_SEARCHES = 3;
const reportKey = z.object({ id: z.string().trim().min(1).max(40), search: z.string().trim().min(1).max(120) });
export const reportSearchesSchema = z.array(reportKey.extend({
  // Keep a closed chain briefly so replaying an earlier page cannot reopen it.
  nextSearchOffset: z.number().int().positive().nullable(),
})).max(MAX_SEARCHES);
export type Search = z.infer<typeof reportSearchesSchema>[number];
const query = reportKey.extend({ searchOffset: z.number().int().nonnegative().default(0) }).strict();
const passage = z.object({
  start: z.number().int().nonnegative().optional(), matchStart: z.number().int().nonnegative(), text: z.string().optional(),
});
type Passage = z.infer<typeof passage>;
const page = z.object({
  id: z.string(), status: z.enum(["done", "failed", "stopped", "interrupted"]),
  error: z.union([z.literal(false), z.string()]).nullish(), more: z.boolean(),
  notRunCount: z.number().int().nonnegative().optional(),
  searchOffset: z.number().int().nonnegative().optional(),
  nextSearchOffset: z.number().int().positive().optional(),
  search: z.string().optional(),
  literalHits: z.number().int().nonnegative().optional(),
  firstMatchStart: z.number().int().nonnegative().optional(),
  lastMatchStart: z.number().int().nonnegative().optional(),
  hitsPerPassage: z.array(z.number().int().positive()).optional(),
  matches: z.array(passage).nonempty(),
});

export type ReportSearchEvidence = {
  search: string;
  literalHits: number;
  passages: number;
  boundaries: [Passage, Passage][];
};

type ReportCall = {
  toolName: string; input?: unknown; output?: unknown; state?: string; shownReportMatches?: number;
};

function displayedPage(call: ReportCall) {
  if (call.toolName !== "checkSubagents" || (call.state && call.state !== "output-available")) return;
  const request = query.safeParse(call.input).data;
  if (!request) return;
  const result = page.safeParse(call.output).data;
  const { id, search, searchOffset } = request;
  if (!result || result.id !== id || (result.search !== undefined && result.search !== search) || result.more !== (result.nextSearchOffset !== undefined)
    || (result.searchOffset !== undefined && result.searchOffset !== searchOffset)) return;
  const { firstMatchStart, lastMatchStart, matches } = result;
  if (firstMatchStart !== undefined && firstMatchStart !== matches[0].matchStart) return;
  if (lastMatchStart !== undefined && (lastMatchStart < matches.at(-1)!.matchStart
    || (result.nextSearchOffset !== undefined && lastMatchStart >= result.nextSearchOffset))) return;
  if (searchOffset && matches[0].matchStart !== searchOffset) return;
  // A clipped result issues the first omitted match instead of the cursor
  // of the full page retained in storage.
  const shown = call.shownReportMatches;
  if (shown !== undefined && (!Number.isSafeInteger(shown) || shown <= 0 || shown > matches.length)) return;
  const omitted = shown === undefined ? undefined : matches[shown];
  const next = omitted?.matchStart ?? result.nextSearchOffset;
  const visible = omitted ? matches.slice(0, shown) : matches;
  if (next !== undefined && visible.some(m => m.matchStart >= next)) return;
  return { request, result, omitted, next, visible };
}

/** A retry can see a different amount of the same page after clipping.
 * Each continuation reached from the beginning remains usable. */
export function completesReportRetry(positions: Set<number>, call: ReportCall) {
  const read = displayedPage(call);
  if (!read || read.result.status !== "done" || (read.result.error && !reportWithHeldActions(read.result))
    || !positions.has(read.request.searchOffset)) return false;
  if (read.next === undefined) return true;
  positions.add(read.next);
  return false;
}

/** A cursor permits rereading its own page even after later pages have
 * arrived. Only a contiguous, successful chain can also establish totals. */
export function issuedReportCursor(calls: ReportCall[], id: string, search: string, offset: number) {
  return calls.some(call => {
    const read = displayedPage(call);
    return read?.next === offset && read.request.id === id && read.request.search === search;
  });
}

/** Follow only consecutive pages in one immutable report. A random offset or
 * JSON fragment cannot establish what happened to earlier literal matches. */
export function reportSearchProgress(previous: Search[] = [], calls: ReportCall[] = []) {
  const searches = previous.slice(), completed = new Map<string, ReportSearchEvidence[]>();
  // Ephemeral only. No totals or report text survive a fold. A saved cursor
  // alone cannot establish what was displayed before it.
  const active = new Map<Search, { evidence: ReportSearchEvidence; last: Passage }>();
  for (const call of calls) {
    const read = displayedPage(call);
    if (!read || read.result.status !== "done" || (read.result.error && !reportWithHeldActions(read.result))) continue;
    const { request: { id, search, searchOffset }, result: { hitsPerPassage, literalHits, matches }, omitted, next, visible } = read;
    const index = searches.findIndex(entry => entry.id === id && entry.search === search);
    if (index < 0 ? searchOffset !== 0 : searches[index].nextSearchOffset !== searchOffset) continue;
    const prior = index < 0 ? undefined : active.get(searches[index]);
    let evidence: ReportSearchEvidence | undefined;
    if (!omitted && literalHits !== undefined && literalHits >= visible.length && (index < 0 || prior)
      && (!hitsPerPassage || (hitsPerPassage.length === matches.length && hitsPerPassage.reduce((sum, n) => sum + n, 0) === literalHits))) {
      evidence = prior?.evidence ?? { search, literalHits: 0, passages: 0, boundaries: [] };
      evidence.literalHits += literalHits;
      evidence.passages += visible.length;
      const left = prior?.last, right = visible[0];
      // Keep original excerpts in pairs so a transport boundary does not
      // obscure the source sequence. Avoid echoing overlapping context.
      if (left?.text && right.text && left.start !== undefined && right.start !== undefined
        && left.start + left.text.length <= right.start && evidence.boundaries.length < MAX_SEARCHES) {
        evidence.boundaries.push([left, right]);
      }
    }
    if (next === undefined) {
      const recent = completed.get(id) ?? [];
      if (evidence) {
        const distinct = recent.filter(entry => entry.search !== search);
        completed.set(id, [evidence, ...distinct].slice(0, MAX_SEARCHES));
      } else completed.set(id, recent);
      if (index < 0) continue;
    }
    if (index >= 0) active.delete(searches.splice(index, 1)[0]);
    const entry = { id, search, nextSearchOffset: next ?? null };
    searches.push(entry);
    if (next && evidence) active.set(entry, { evidence, last: visible.at(-1)! });
    if (searches.length > MAX_SEARCHES) active.delete(searches.shift()!);
  }
  return { searches, completed };
}

export type ReportSearchSource = {
  current: () => Search[] | undefined;
  visible: (ids: string[]) => Promise<ReadonlySet<string>>;
};
