import { asSchema, type ToolSet } from "ai";

/** Measure the same unmodified parameters the SDK will send. */
export async function prepareToolDefinitions(tools: ToolSet) {
  return await Promise.all(Object.entries(tools).map(async ([name, tool]) => tool.type === "provider"
    ? { type: "provider" as const, name, id: tool.id, args: tool.args }
    : { type: "function" as const, name, description: tool.description, inputSchema: await asSchema(tool.inputSchema).jsonSchema }));
}
