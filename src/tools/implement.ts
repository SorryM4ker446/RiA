import { approvalGate } from "./approval";
import { builtinSpecs, type BuiltinId, type BuiltinInput } from "./specs";
import type { ToolDescriptor, ToolSpec } from "./types";

// Handlers can only supply execution behavior. Each handler receives the
// parsed input of its own spec, including server-side approval bindings.
export function implementBuiltin<Id extends BuiltinId, Output>(
  id: Id,
  handler: Omit<ToolDescriptor<BuiltinInput<Id>, Output>, keyof ToolSpec | "id">,
): ToolDescriptor<BuiltinInput<Id>, Output> & { id: Id } {
  const spec: ToolSpec = builtinSpecs[id];
  return { id, ...spec, ...(spec.approval ? approvalGate(spec.approval) : {}), ...handler };
}
