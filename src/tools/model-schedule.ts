import { wrapLanguageModel, type LanguageModel, type ModelMessage, type ToolCallRepairFunction, type ToolSet } from "ai";
import { ToolSchedule, type ToolAccess } from "@/lib/agent/tool-schedule";
import type { DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import type { AnyToolDescriptor } from "./types";

type Call = { messages?: ModelMessage[]; toolCallId?: string };

/** The SDK may ask for approval long before dispatch. Carry only the
 * position and declared effects forward, never an authorization decision. */
export function createModelSchedule(offered: AnyToolDescriptor[], workspace?: string, chatId?: string | null, directoryScope?: DelegatedDirectory) {
  const schedule = new ToolSchedule();
  const planned = new WeakMap<object, ReturnType<ToolSchedule["plan"]>>();
  const access = (tool: AnyToolDescriptor, input: unknown): ToolAccess =>
    typeof tool.access === "function" ? tool.access(input, workspace, chatId, directoryScope) : tool.access ?? "exclusive";

  function prepare(tool: AnyToolDescriptor, input: unknown, call?: Call) {
    const operation = schedule.plan(call?.messages, access(tool, input), call?.toolCallId);
    planned.set(input as object, operation);
    return operation;
  }

  function operation(tool: AnyToolDescriptor, input: unknown, call?: Call) {
    const plan = planned.get(input as object);
    return plan && plan.batch === call?.messages ? plan : schedule.plan(call?.messages, access(tool, input), call?.toolCallId);
  }

  function bind(tools: ToolSet) {
    // Validation failures bypass both approval and execution in the SDK.
    // Preserve its error unchanged, but prevent a dependent action from
    // running against the old state. Never accept a model-supplied binding.
    const recordInvalid: ToolCallRepairFunction<ToolSet> = async ({ toolCall, messages }) => {
      const tool = offered.find(item => item.id === toolCall.toolName);
      if (!tool || !tools[tool.id]) return null;
      let raw: unknown;
      try { raw = JSON.parse(toolCall.input); } catch { raw = undefined; }
      const parsed = typeof tool.access === "function" ? tool.inputSchema.safeParse(raw) : undefined;
      const input = parsed?.success ? { ...parsed.data, binding: undefined } : {};
      schedule.refused(schedule.plan(messages, access(tool, input), toolCall.toolCallId));
      return null;
    };
    const sdk = { tools, experimental_repairToolCall: recordInvalid };
    // generateText validates all calls concurrently. Capture provider order
    // before validation so a late invalid call cannot veto an earlier write.
    function forGeneration(model: Extract<LanguageModel, { specificationVersion: "v3" }>) {
      return { ...sdk, model: wrapLanguageModel({ model, middleware: {
        specificationVersion: "v3",
        async wrapGenerate({ doGenerate }) {
          const result = await doGenerate();
          schedule.beginBatch(result.content.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []));
          return result;
        },
      } }) };
    }
    return { sdk, forGeneration };
  }

  return { schedule, prepare, operation, bind };
}
