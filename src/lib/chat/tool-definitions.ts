import { asSchema, jsonSchema, type ToolSet } from "ai";
import { externalToolIdPattern } from "@/lib/extensions/schema";
import { COMPACTED_TAIL, estimateTextTokens, type ContextBudget } from "@/lib/models/context-budget";
import { TERMINAL_COMPANION_TOOLS, TERMINAL_FOLDER_TOOLS } from "@/tools/terminal-companions";

// These local tool parameters repeat guidance in the tool descriptions.
// Keep format-specific hints, units, search syntax and every validation rule.
const repeatedHints = new Set([
  "grantId", "path", "directory", "cwd", "command", "timeoutSeconds", "runInBackground", "interactive",
  "instructionsVersion", "destinationInstructionsVersion", "offset", "expectedVersion", "extensions", "literal", "cursor",
  "expectedHash", "oldText", "newText", "contextBefore", "contextAfter", "replaceAll", "content", "format",
  "readRunId", "readCallId", "svgView", "pdfView", "sheet", "table", "startLine", "startColumn",
]);

function omitRepeatedHints(schema: unknown) {
  if (!schema || typeof schema !== "object") return;
  if ("properties" in schema && schema.properties && typeof schema.properties === "object") {
    for (const [name, field] of Object.entries(schema.properties)) {
      if (field && typeof field === "object" && repeatedHints.has(name)) delete field.description;
      omitRepeatedHints(field);
    }
  }
  if ("items" in schema) omitRepeatedHints(schema.items);
}

/** Prepare the turn's private registry and measure the exact schemas submitted to the SDK. */
export async function prepareToolDefinitions(tools: ToolSet, budget: ContextBudget) {
  const definitions = await Promise.all(Object.entries(tools).map(async ([name, tool]) => tool.type === "provider"
    ? { type: "provider" as const, name, id: tool.id, args: tool.args }
    : { type: "function" as const, name, description: tool.description, inputSchema: await asSchema(tool.inputSchema).jsonSchema }));
  // Leave room for the history tail when aiming for the post-fold target.
  const room = budget.targetTokens - Math.floor(budget.triggerTokens * COMPACTED_TAIL);
  if (estimateTextTokens(JSON.stringify(definitions)) <= room) return definitions;
  for (const definition of definitions) {
    if (definition.type !== "function" || externalToolIdPattern.test(definition.name)) continue;
    const schema = structuredClone(definition.inputSchema);
    if (schema.$schema === "http://json-schema.org/draft-07/schema#") delete schema.$schema;
    if (TERMINAL_FOLDER_TOOLS.has(definition.name) || TERMINAL_COMPANION_TOOLS.has(definition.name)) omitRepeatedHints(schema);
    const tool = tools[definition.name];
    const { validate } = asSchema(tool.inputSchema);
    tools[definition.name] = { ...tool, inputSchema: jsonSchema(schema, { validate }) };
    definition.inputSchema = schema;
  }
  return definitions;
}
