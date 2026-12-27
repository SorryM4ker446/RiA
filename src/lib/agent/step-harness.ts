import type { ModelMessage, ToolSet } from "ai";
import { prepareToolDefinitions } from "@/lib/chat/tool-definitions";
import { stepToolOffer } from "@/tools/deferred";
import { createModelProgress } from "@/tools/model-progress";

type OfferOptions = {
  only?: string[];
  include?: (expandedNotes: boolean, resumingReport: boolean) => string[];
};

/** Plan from confirmed history. The model's tool definitions, context
 * estimate and summary prefix must all describe the same offer. Refitting
 * an already dispatched request may change its prompt but not its tools. */
export async function createStepHarness(tools?: ToolSet) {
  const definitions = tools ? await prepareToolDefinitions(tools) : [];
  let offer: ReturnType<typeof stepToolOffer> | undefined;
  function select(history: ModelMessage[], options: OfferOptions = {}) {
    return (covered: ReadonlySet<string>, expandedNotes = false, resumingReport = false) => {
      if (!tools) return {};
      offer = stepToolOffer(tools, definitions, history, covered, options.only, options.include?.(expandedNotes, resumingReport));
      return offer;
    };
  }
  return {
    definitions, select,
    get offered() { return offer?.tools; },
    sent() {
      if (!tools || !offer?.activeTools) return tools;
      const names = new Set(offer.activeTools);
      return names.size ? Object.fromEntries(Object.entries(tools).filter(([name]) => names.has(name))) : undefined;
    },
    // A new instruction arriving during a text-only response gets its own
    // SDK registry. The original registry retains its discovery metadata.
    startLoop() {
      const progress = createModelProgress(tools && { ...tools });
      return {
        tools: progress.tools,
        beforeStep: progress.beforeStep,
        get finalAnswerOnly() { return progress.finalAnswerOnly; },
        // A policy stop must not consume another allowance or turn a
        // completed text-only response into a budget refusal.
        stopWhen(canContinue: () => Promise<boolean>) {
          return async () => progress.finalAnswerOnly || !await canContinue();
        },
        select(history: ModelMessage[], options?: OfferOptions) {
          return select(history, progress.finalAnswerOnly ? { only: [] } : options);
        },
        selection() {
          return { ...(progress.finalAnswerOnly ? { toolChoice: "none" as const } : {}),
            ...(offer?.activeTools ? { activeTools: offer.activeTools } : {}) };
        },
      };
    },
  };
}

export type StepHarness = Awaited<ReturnType<typeof createStepHarness>>;
