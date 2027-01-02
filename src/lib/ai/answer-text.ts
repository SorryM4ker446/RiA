import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { appliedUpdates, type SteeringRecord } from "@/lib/chat/steering";
import { crossesMarkup } from "@/lib/markdown/paragraph-boundaries";
import { displaySteps, hasLocalToolResult, splitsSurrogatePair } from "./message-steps";
import { readDisplayPhase, type DisplayPhase } from "./text-phase";
import type { PersistedAssistantToolMessagePayload } from "./ui-message";

type Content = { type: string; text?: string; providerMetadata?: SharedV3ProviderOptions };
type Step = { text?: string; calls: string[]; continuesText?: true; phases?: { phase: DisplayPhase; start: number; end: number }[] };

/** SDK content belongs to one model step. Text with no usable phase still
 * contributes to its report. A commentary-only step has no report. */
export function finalStepText(content: readonly Content[]) {
  return content.flatMap(part => part.type === "text" && readDisplayPhase(part.providerMetadata) !== "commentary"
    ? [part.text ?? ""] : []).join("");
}

function projectStep(step: Step, from = 0) {
  const text = step.text ?? "";
  let body = "";
  for (const range of step.phases ?? []) {
    if (range.phase !== "commentary" || range.end <= from) continue;
    body += text.slice(from, range.start);
    from = range.end;
  }
  return body + text.slice(from);
}

function joinParagraphs(parts: string[]) {
  const output: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (index) {
      const previous = parts[index - 1];
      const between = previous.slice(previous.trimEnd().length) + part.slice(0, part.length - part.trimStart().length);
      const lines = between.match(/\r\n?|\n/g)?.length ?? 0;
      // A newly inserted LF can complete a bare CR instead of starting
      // the next blank line. Preserve both original strings.
      if (lines < 2) {
        const completesCR = previous.endsWith("\r") && !part.startsWith("\n");
        output.push("\n".repeat(2 - lines + Number(completesCR)));
      }
    }
    output.push(part);
  }
  return output.join("");
}

/** All positions are in the step's untrimmed source. The visible copy
 * trims only the two outer edges. Stored text and steering offsets never
 * acquire paragraph separators added by this projection. */
function answerText(text: string, steps: Step[], records?: readonly SteeringRecord[]) {
  const full = text.trim();
  const whole = { full, body: full, earlier: "", sections: [full] };
  const revisions = new Map<number, number>();
  let revision = 0;
  for (const { textOffset } of appliedUpdates(records)) {
    if (textOffset === undefined) continue;
    if (textOffset < revision || textOffset > full.length || !Number.isSafeInteger(textOffset)
      || splitsSurrogatePair(full, textOffset)) return whole;
    if (textOffset) revisions.set(textOffset, textOffset);
    revision = textOffset;
  }
  if (!revision && (!steps.length || (steps.length === 1 && !steps[0].phases?.length))) return whole;
  if (!steps.length) steps = [{ text: full, calls: [] }];
  const raw = steps.map(step => step.text ?? "").join("");
  if (raw.trim() !== full) return whole;
  const last = steps.at(-1)!;
  const candidate = projectStep(last);
  const cuts = new Set<number>();
  let keepAnswerTogether = false;
  let offset = raw.trimStart().length - raw.length;
  for (const step of steps) {
    const part = step.text ?? "";
    // Whitespace after an earlier draft is outside its visible offset.
    // It still belongs to that step, so it cannot indent a new heading.
    const visibleEnd = offset + part.trimEnd().length;
    if (revisions.has(visibleEnd) && step !== last) revisions.set(visibleEnd, Math.min(full.length, offset + part.length));
    if (step !== last && step.phases?.some(range => range.phase === "final_answer"
      && part.slice(Math.max(range.start, revision - offset), range.end).trim())) {
      // An earlier explicit answer in the current revision can also be a deliverable.
      keepAnswerTogether = true;
    }
    const commentary = step.phases?.filter(range => range.phase === "commentary").at(-1);
    const projected = commentary ? projectStep(step).trim() : "";
    if (commentary && projected && part.slice(commentary.end).trim() === projected) {
      cuts.add(offset + commentary.end);
    }
    offset += part.length;
    if (step.calls.length && !step.continuesText && step !== last) cuts.add(offset);
  }
  // Applied instructions already divide the transcript into independent
  // documents. Check ambiguous tool and phase cuts within each one so
  // an unfinished fence in the old draft cannot swallow the revised answer.
  const sections: string[] = [];
  let start = 0;
  for (const end of [...revisions.values(), full.length]) {
    if (end <= start) continue;
    const document = full.slice(start, end);
    const local = [...cuts].filter(at => at > start && at < end).map(at => at - start);
    if (keepAnswerTogether && start >= revision || crossesMarkup(document, local)) {
      sections.push(document);
      if (start >= revision) keepAnswerTogether = true;
    } else {
      let from = 0;
      for (const at of [...local, document.length]) {
        const part = document.slice(from, at);
        if (!part.trim()) {
          // A blank step at the end of a draft still counts toward the
          // positions of later instructions in the untrimmed transcript.
          if (at === document.length && sections.length) sections[sections.length - 1] += part;
          continue;
        }
        sections.push(part);
        from = at;
      }
    }
    start = end;
  }
  if (!sections.length) return whole;
  const formatted = joinParagraphs(sections);
  if (!keepAnswerTogether && (!candidate.trim() || revision === full.length)) return { full: formatted, earlier: "", body: "", sections };
  // Skip blank lines but preserve any indentation on the first code line.
  const body = sections.at(-1)!.replace(/^(?:[ \t]*[\r\n])+/, "").trimEnd();
  // We can collapse a single, contiguous prefix. Interleaved process
  // notes stay visible and cannot take any unclassified text with them.
  if (!keepAnswerTogether && last.phases?.some(range => range.phase === "commentary") && candidate.trim() !== body.trim()) {
    return { full: formatted, earlier: "", body: candidate.trim(), sections };
  }
  return { full: formatted, body, earlier: joinParagraphs(sections.slice(0, -1)).trimEnd(), sections };
}

/** Mirror finalStepText for evaluation. A conservative presentation fallback
 * (for example, a split inside a code fence) cannot turn a progress update
 * into a delivered answer. */
export function savedFinalStepText(reply: Pick<PersistedAssistantToolMessagePayload, "text" | "steps" | "steering">) {
  const steps = displaySteps.safeParse(reply.steps).data;
  const last = steps?.at(-1);
  const text = reply.text.trim();
  const update = appliedUpdates(reply.steering).at(-1)?.textOffset ?? 0;
  const from = Number.isSafeInteger(update) && update > 0 && update <= text.length && !splitsSurrogatePair(text, update) ? update : 0;
  const raw = steps?.map(step => step.text ?? "").join("");
  if (!last || !raw || raw.trim() !== text) return text.slice(from).trim();
  const start = raw.trimStart().length - (last.text?.length ?? 0);
  return projectStep(last, Math.max(0, from - start)).trim();
}

export function savedAnswerText(reply: Pick<PersistedAssistantToolMessagePayload, "text" | "steps" | "steering">) {
  const steps = displaySteps.safeParse(reply.steps).data ?? [];
  return answerText(reply.text, steps, reply.steering);
}

/** A resumed approval can have a flattened saved prefix, then SDK step
 * markers for only the newly generated parts. Never count that prefix twice. */
export function visibleAnswerText(message: UIMessage, text: string, records?: readonly SteeringRecord[]) {
  const first = message.parts.findIndex(part => part.type === "step-start");
  const saved = (message.metadata as { steps?: unknown } | undefined)?.steps;
  const steps: Step[] = first !== 0 && saved ? displaySteps.safeParse(saved).data ?? [] : [];
  if (first < 0 && steps.length) return answerText(text, steps, records);
  let step: Step | undefined;
  for (const part of message.parts.slice(Math.max(0, first))) {
    if (part.type === "step-start") {
      step = { calls: [] };
      steps.push(step);
      continue;
    }
    if (part.type !== "text" && !("toolCallId" in part)) continue;
    if (!step) { step = { calls: [] }; steps.push(step); }
    if (part.type === "text") {
      const start = step.text?.length ?? 0;
      step.text = (step.text ?? "") + part.text;
      const phase = readDisplayPhase(part.providerMetadata);
      if (phase && part.text) (step.phases ??= []).push({ phase, start, end: step.text.length });
    } else if (hasLocalToolResult(part)) {
      step.calls.push(part.toolCallId);
    }
  }
  return answerText(text, steps, records);
}
