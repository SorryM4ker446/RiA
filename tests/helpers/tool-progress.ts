import type { ToolStep } from "@/lib/agent/tool-progress";
import { createModelProgress } from "@/tools/model-progress";

export function repetitionAdvice(steps: readonly ToolStep[]) {
  const progress = createModelProgress();
  const messages = steps.map(step => progress.beforeStep(step)).at(-1) ?? [];
  return { messages, stop: progress.finalAnswerOnly };
}
