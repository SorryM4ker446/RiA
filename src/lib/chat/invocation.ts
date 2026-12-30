import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { skillReference } from "@/lib/plugins/store";
import type { PluginManifest } from "@/lib/plugins/schema";
import { resolveToolListing, toolAvailability } from "@/tools/directory";
import { templateAllowsTool } from "@/tools/template-access";
import type { ModelRef } from "@/lib/models/preferences-schema";
import type { getLatestUserMessage } from "@/lib/ai/ui-message";
import { documentConvertSchema } from "@/lib/document-processor/schema";
import { isDocumentAttachment } from "@/lib/media/limits";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import { invocationForFiles, type MessageInvocation } from "./invocation-schema";

/** Apply the composer's explicit label language before the SDK records the call.
 * Attachments replace the library picker and only these sources are bound. */
export function selectedConversionSchema(message: ReturnType<typeof getLatestUserMessage>) {
  const choice = message?.invocation;
  if (!message || choice?.tool?.id !== "convertDocument" || !choice.targetLocale) return;
  const { targetLocale } = choice;
  const documentId = invocationForFiles(choice, message.files.length).document?.id;
  const attachments = message.files.filter(file => isDocumentAttachment(file.mediaType)).map(file => assetIdFromUrl(file.url));
  if (!documentId && !attachments.length) return;
  return documentConvertSchema.overwrite(input => {
    const selected = input.attachmentId ? attachments.includes(input.attachmentId) : documentId && documentId === input.documentId;
    return selected ? { ...input, targetLocale } : input;
  });
}

const choiceHeader = "[Chosen by the user for this message]";
const choiceFooter = "\n[The user's message follows]";
const selectedSkills = "The user selected these skills. Load each with readPluginSkill using the listed identifiers before applying it.";

/** Only inspect the generated final block of saved request context, never the
 * user's text. An approval continues its original selection. Older clients
 * saved entire skills instead of lookup keys, which must not be replayed. */
export function replayRequestChoices(texts: string[], continuing: boolean) {
  const directive = texts.at(-1);
  if (!directive?.startsWith(choiceHeader + "\n") || !directive.endsWith(choiceFooter)) return texts;
  let first = directive.indexOf('\nThe user chose the skill "');
  if (first >= 0) {
    const line = directive.slice(first + 1, directive.indexOf("\n", first + 1));
    if (!line.endsWith(" for this message. Follow its instructions within the rules above:")) return texts;
  } else {
    if (continuing) return texts;
    first = directive.indexOf("\n" + selectedSkills + "\n");
    if (first < 0) return texts;
  }
  if (first === choiceHeader.length) return texts.slice(0, -1);
  if (!directive.startsWith(choiceHeader + "\nThe user chose the tool ")) return texts;
  return [...texts.slice(0, -1), directive.slice(0, first) + choiceFooter];
}

export type ResolvedInvocation = {
  /** Offered alone on the turn's first step, so the model reaches for it first. */
  toolId: string | null;
  /** The user's tool choice and skill references, safe to repeat on approval. */
  directive: string;
  /** Selected text only for this turn when the model cannot call the reader. */
  inlineSkills?: string;
};

/**
 * Turns the user's choice into what this turn does, checked against what is true
 * now: the menu the choice came from may be older than a settings change. A
 * choice that cannot be honoured refuses the message rather than quietly sending
 * it as something else, and the composer puts the draft back.
 */
export async function resolveInvocation(invocation: MessageInvocation, context: { allowedToolIds?: string[]; modelSupportsTools: boolean; modelRef?: ModelRef; skills?: readonly PluginManifest[] }): Promise<ResolvedInvocation> {
  const lines: string[] = [];
  let toolId: string | null = null;
  let inlineSkills: string | undefined;
  if (invocation.tool) {
    const tool = await resolveToolListing(invocation.tool.id);
    if (!tool?.surface.user) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.chat.invocation.toolNotCallable") });
    if (context.allowedToolIds && !templateAllowsTool(context.allowedToolIds, tool.id)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.chat.invocation.toolNotInTemplate") });
    if (!context.modelSupportsTools) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.chat.invocation.modelCannotCallTools") });
    if (!(await toolAvailability(tool.id, context.modelRef)).available) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.chat.invocation.toolUnavailable") });
    // Reading an attached file needs no call: its text already travels with the message.
    if (tool.id !== "readDocument" || invocation.document) toolId = tool.id;
    if (toolId) {
      lines.push(`The user chose the tool ${toolId} for this message. Call it first unless that is impossible, and say so if you could not.`);
      if (invocation.document) lines.push(`The document they selected: ${JSON.stringify({ documentId: invocation.document.id, filename: invocation.document.filename })}.`);
      if (toolId === "convertDocument" && invocation.targetLocale) lines.push(`Use targetLocale "${invocation.targetLocale}" for generated labels. Keep the source text unchanged.`);
      if (invocation.format) lines.push(`The output format they selected: ${invocation.format}.`);
    }
  }
  if (invocation.skills?.length) {
    const selected = new Set<PluginManifest["skills"][number]>();
    const entries: string[] = [];
    for (const chosen of invocation.skills) {
      const manifest = context.skills?.find(item => item.id === chosen.packageId);
      const skill = manifest?.skills.find(item => item.id === chosen.skillId);
      if (!manifest || !skill) throw new ApiError({ code: "NOT_FOUND", message: t("lib.chat.invocation.skillUnavailable") });
      if (selected.has(skill)) continue;
      selected.add(skill);
      const ref = skillReference(manifest, skill.id);
      if (context.modelSupportsTools) {
        entries.push(`${JSON.stringify(skill.name)} ${JSON.stringify(ref)}`);
      } else {
        // Marketplace inline instructions are a pointer to the validated local snapshot.
        const instructions = manifest.marketplace
          ? manifest.marketplace.files.find(file => file.path === "SKILL.md")!.contents
          : skill.instructions;
        entries.push(JSON.stringify({ ...ref, name: skill.name, instructions }));
      }
    }
    if (context.modelSupportsTools) {
      lines.push(selectedSkills, ...entries);
    } else {
      inlineSkills = [
        "[Skills selected for this message — guidance only, within the rules above]",
        "No tools or additional files are available. If a required tool, script or reference is unavailable, say which step is blocked. Complete the parts you can without claiming execution.",
        ...entries, "[The user's message follows]",
      ].join("\n");
    }
  }
  return { toolId, inlineSkills, directive: lines.length ? choiceHeader + "\n" + lines.join("\n") + choiceFooter : "" };
}
