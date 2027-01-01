import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import { convertToLanguageModelPrompt, standardizePrompt } from "ai/internal";
import type { StepResources } from "@/lib/agent/model-step";
import { contextCalibration } from "@/lib/models/context-calibration";
import { getModelPreferences, modelForCall } from "@/lib/models/preferences";
import { createLocalFileImages, type LocalFileImages } from "@/lib/project-files/content";
import { prepareStepImages, type StepImageSource } from "./step-images";

/** Chat and delegated work use the same resource readers. The image
 * registry and selected model remain local to each caller. */
export const stepResources: StepResources<LocalFileImages, StepImageSource> = {
  createLocalFileImages,
  prepareStepImages,
  async loadModel(ref) {
    const model = modelForCall(await getModelPreferences(), "chat", ref) ?? null;
    return { model, calibration: await contextCalibration(ref) };
  },
};

export async function stepPrompt(model: LanguageModelV3, system: string, messages: ModelMessage[]) {
  return convertToLanguageModelPrompt({ prompt: await standardizePrompt({ system, messages }),
    supportedUrls: await model.supportedUrls, download: undefined });
}
