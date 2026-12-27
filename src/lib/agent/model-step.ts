import type { ModelMessage } from "ai";
import type { createStepContext } from "@/lib/chat/step-context";
import { contextBudget } from "@/lib/models/context-budget";
import { modelRefKey, type ModelLibraryItem, type ModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";
import { projectReasoning } from "@/lib/models/reasoning-replay";

type Context = Pick<ReturnType<typeof createStepContext>, "report" | "retarget">;
type Capabilities = Pick<ModelLibraryItem, "supportsImageInput" | "contextLength" | "maxOutputTokens">;
export type StepResources<Images, Source> = {
  createLocalFileImages(supportsImages: () => boolean): Images;
  prepareStepImages(messages: ModelMessage[], options: Source & {
    supportsImages: boolean; inputTokens: number; localFileImages: Images;
  }): Promise<ModelMessage[]>;
  loadModel(ref: ModelRef): Promise<{ model: Capabilities | null; calibration: number }>;
};

/** Every projection starts from the SDK history. A switch invalidates the
 * previous model's image support, reasoning replay and token calibration. */
export function createStepTarget<Images, Source>(ref: ModelRef, model: Capabilities | null | undefined,
  limits: ModelPreferences["contextLimits"], resources: StepResources<Images, Source>) {
  let active = ref;
  let images = model?.supportsImageInput === true;
  const localFileImages = resources.createLocalFileImages(() => images);
  const initialBudget = contextBudget(model, limits[modelRefKey(ref)]);
  return {
    get ref() { return active; },
    localFileImages, initialBudget,
    project(messages: ModelMessage[], context: Context, options: Source) {
      return resources.prepareStepImages(projectReasoning(messages, active), {
        ...options, supportsImages: images, inputTokens: context.report.budget.inputTokens, localFileImages,
      });
    },
    async retarget(next: ModelRef, context: Context) {
      const { model: replacement, calibration } = await resources.loadModel(next);
      active = next;
      images = replacement?.supportsImageInput === true;
      context.retarget(contextBudget(replacement, limits[modelRefKey(next)]), calibration);
    },
  };
}
