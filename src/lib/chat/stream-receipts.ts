import type { ToolSet, UIMessage, UIMessageChunk, UIMessageStreamWriter } from "ai";
import type { ToolDispatch, ToolReceipt } from "@/lib/agent/tool-runtime";
import { UNKNOWN_STEP_OUTCOME } from "@/lib/agent/run-budget";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

/** One chat execution, including the approved calls claimed by this run.
 * The SDK can abort its reader while a local tool is saving a result. Keep
 * cancellable reservations separate from undelivered tool results. */
export function streamReceipts(signal: AbortSignal, continued?: UIMessage) {
  const available = new Set(continued?.parts.flatMap(part =>
    "state" in part && part.state === "approval-responded" && part.approval.approved ? [part.toolCallId] : []));
  type Call = Parameters<ToolDispatch>[0] & { receipt?: ToolReceipt };
  const pending = new Map<string, Call>();
  const preparing = new Set<() => Promise<boolean>>();
  const dispatched: ToolDispatch = dispatch => {
    const { toolCallId } = dispatch;
    const call: Call = dispatch;
    pending.set(toolCallId, call);
    return receipt => {
      if (!signal.aborted && pending.get(toolCallId) === call) call.receipt = receipt;
    };
  };
  dispatched.preparing = cancel => {
    preparing.add(cancel);
    return () => { preparing.delete(cancel); };
  };
  function observe(chunk: UIMessageChunk) {
    if (chunk.type === "tool-input-available") available.add(chunk.toolCallId);
    if (chunk.type === "tool-output-error" || chunk.type === "tool-output-denied"
      || chunk.type === "tool-output-available" && !chunk.preliminary) {
      pending.delete(chunk.toolCallId);
      available.delete(chunk.toolCallId);
    }
  }
  async function interrupt(writer: UIMessageStreamWriter, tools: ToolSet | undefined, errorText: (error: unknown) => string) {
    // Freeze the set before awaiting writes. Never wait on a tool, restart
    // one or accept a result that arrived after cancellation.
    const calls = [...pending.values()].map(call => ({
      ...call, recorded: call.receipt?.recorded ?? call.closeUnknown(),
    }));
    pending.clear();
    if (signal.aborted && preparing.size) {
      const closing = [...preparing].map(cancel => cancel());
      preparing.clear();
      await Promise.all(closing);
    }
    for (const { toolName, toolCallId, input, receipt, recorded } of calls) {
      // Some calls with a review are held until a result or approval arrives.
      // Publish them through the same SDK accumulator as ordinary results.
      if (!available.has(toolCallId)) {
        writer.write({ type: "tool-input-available", toolName, toolCallId, input, title: tools?.[toolName]?.title });
      }
      if (await recorded && receipt) {
        if ("output" in receipt) writer.write({ type: "tool-output-available", toolCallId, output: receipt.output });
        else writer.write({ type: "tool-output-error", toolCallId, errorText: errorText(receipt.error) });
      } else {
        writer.write({ type: "tool-output-error", toolCallId, errorText: errorText(new ApiError({
          code: "CONFLICT", message: t("runs.step.outcomeUnknownGuidance"), details: { reason: UNKNOWN_STEP_OUTCOME },
        })) });
      }
    }
  }
  return { dispatched, observe, interrupt };
}
