import { getLocale, t, type Locale } from "@/lib/locale";
import { assistantConfigSchema, type AssistantConfig, type AssistantTemplate } from "./schema";

/**
 * The four templates every workspace starts with. They are ordinary templates
 * stored with the others and can be edited, copied or deleted. Migrations seed
 * and update untouched defaults. These definitions are also used to restore
 * deleted defaults at the current revision.
 *
 * The descriptions are the Chinese interface strings, so the English interface
 * shows its own wording for a default that has not been reworded.
 *
 * The instructions describe what to prioritize for the relevant work. Common
 * rules and the mechanics of using an available tool belong in the shared
 * prompt and tool descriptions.
 */
const presets = {
  builtin_knowledge: "knowledge", builtin_writing: "writing", builtin_coding: "coding", builtin_research: "research",
} as const;
type PresetId = keyof typeof presets;
function presetText(id: PresetId, locale: Locale) {
  const key = presets[id];
  return { name: t(`ui.assistant.${key}.name`, locale), description: t(`ui.assistant.${key}.description`, locale) };
}

// Compare each field to its own stored default. Edits and historical snapshots
// may share text with a different template or with an unrelated UI string.
export function assistantText(id: string, { name, description }: Pick<AssistantConfig, "name" | "description">, locale = getLocale()) {
  if (!Object.hasOwn(presets, id)) return { name, description };
  const stored = presetText(id as PresetId, "zh-CN");
  const translated = presetText(id as PresetId, locale);
  return { name: name === stored.name ? translated.name : name, description: description === stored.description ? translated.description : description };
}

const preset = (id: PresetId, revision: number, instructions: string, tools: string[]): AssistantTemplate => ({
  id, revision, builtin: true, config: assistantConfigSchema.parse({ ...presetText(id, "zh-CN"), instructions, tools }),
});

export const DEFAULT_ASSISTANTS: readonly AssistantTemplate[] = [
  preset("builtin_knowledge", 4,
    "When the question depends on the user's materials, search their knowledge base and open the relevant document if an excerpt leaves the rule or its scope unclear. Distinguish outside sources when they help fill a gap. Use the user's request to decide whether to export an answer or save a knowledge entry.",
    ["searchKnowledge", "readDocument", "webSearch", "convertDocument", "saveKnowledgeEntry"]),
  preset("builtin_writing", 3,
    "Write for the intended audience and purpose. When revising, preserve the user's meaning, voice and established facts except where they ask for a change. Draw on their material when it helps and verify consequential factual details when needed.",
    ["searchKnowledge", "readDocument", "webSearch", "convertDocument", "saveKnowledgeEntry"]),
  preset("builtin_coding", 5,
    "For code changes or debugging, start with the code that owns the behavior. Make the smallest coherent change and preserve unrelated work. Choose checks that exercise the affected behavior and report what they established. Consult relevant library or API documentation when the project leaves a question open.",
    ["runTerminalCommand", "searchKnowledge", "readDocument", "webSearch", "createTask"]),
  preset("builtin_research", 4,
    "Use the sources that fit the question, and prefer original sources where available. For claims that differ, check whether dates, scope or definitions explain the difference. Explain what the evidence can establish and what remains uncertain.",
    ["webSearch", "searchKnowledge", "readDocument", "convertDocument", "saveKnowledgeEntry", "createTask"]),
];
