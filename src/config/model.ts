type ModelConfig = {
  id: string;
  label: string;
  description: string;
  supportsImageInput: boolean;
};

// This catalog is used for offline checks and test fixtures. Live model names
// and descriptions come from the provider or the user.
// Revision of this curated list, not a claim that provider availability was checked.
export const MODEL_CATALOG_REVISION = "2026-08-30";

export const OPENROUTER_MODELS = [
  {
    id: "anthropic/claude-opus-4.6",
    label: "Claude Opus 4.6",
    description: "High-quality reasoning for complex tasks",
    supportsImageInput: true,
  },
  {
    id: "deepseek/deepseek-v4-pro",
    label: "deepseek-v4-pro",
    description: "DeepSeek",
    supportsImageInput: false,
  },
  {
    id: "google/gemini-3-flash-preview",
    label: "Gemini 3 Flash Preview",
    description: "Fast reasoning",
    supportsImageInput: true,
  },
  {
    id: "deepseek/deepseek-v4-flash",
    label: "deepseek-v4-flash",
    description: "deepseek-flash",
    supportsImageInput: false,
  },
  {
    id: "minimax/minimax-m2.7",
    label: "MiniMax M2.7",
    description: "Agent and coding tasks",
    supportsImageInput: false,
  },
  {
    id: "minimax/minimax-m2.5",
    label: "MiniMax M2.5",
    description: "Efficient multitasking",
    supportsImageInput: false,
  },
  {
    id: "xiaomi/mimo-v2-pro",
    label: "MiMo V2 Pro",
    description: "Long-context agent tasks",
    supportsImageInput: false,
  },
  {
    id: "nvidia/nemotron-3-super-120b-a12b:free",
    label: "Nemotron 3 Super 120B (free)",
    description: "Free to use",
    supportsImageInput: false,
  },
  {
    id: "google/gemini-2.5-flash",
    label: "Gemini 2.5 Flash",
    description: "Reliable everyday use",
    supportsImageInput: true,
  },
  {
    id: "google/gemini-2.5-flash-lite",
    label: "Gemini 2.5 Flash Lite",
    description: "Low latency and cost",
    supportsImageInput: true,
  },
] as const satisfies readonly ModelConfig[];

export type SupportedModelId = (typeof OPENROUTER_MODELS)[number]["id"];

export const DEFAULT_MODEL: SupportedModelId = "anthropic/claude-opus-4.6";

export const OPENROUTER_IMAGE_MODELS = [
  {
    id: "google/gemini-2.5-flash-image",
    label: "Nano Banana (Gemini 2.5 Flash Image)",
    description: "Good value",
    supportsImageInput: true,
  },
  {
    id: "google/gemini-3.1-flash-image-preview",
    label: "Nano Banana 2 (Gemini 3.1 Flash Image Preview)",
    description: "Balanced speed and quality",
    supportsImageInput: true,
  },
  {
    id: "google/gemini-3-pro-image-preview",
    label: "Nano Banana Pro (Gemini 3 Pro Image Preview)",
    description: "High-fidelity generation for complex images",
    supportsImageInput: true,
  },
  {
    id: "bytedance-seed/seedream-4.5",
    label: "Seedream 4.5",
    description: "Realistic images and consistent edits",
    supportsImageInput: true,
  },
  {
    id: "openai/gpt-5-image-mini",
    label: "GPT-5 Image Mini",
    description: "Low latency",
    supportsImageInput: true,
  },
  {
    id: "openai/gpt-5-image",
    label: "GPT-5 Image",
    description: "High-quality text and image generation",
    supportsImageInput: true,
  },
] as const satisfies readonly ModelConfig[];

export type SupportedImageModelId = (typeof OPENROUTER_IMAGE_MODELS)[number]["id"];

export const DEFAULT_IMAGE_MODEL: SupportedImageModelId = "google/gemini-2.5-flash-image";

export const OPENROUTER_VIDEO_MODELS = [
  {
    id: "bytedance/seedance-2.0",
    label: "Seedance 2.0",
    description: "High-quality video generation",
    supportsImageInput: true,
  },
  {
    id: "bytedance/seedance-2.0-fast",
    label: "Seedance 2.0 Fast",
    description: "Fast video generation",
    supportsImageInput: true,
  },
  {
    id: "openai/sora-2-pro",
    label: "Sora 2 Pro",
    description: "High-fidelity video generation",
    supportsImageInput: true,
  },
] as const satisfies readonly ModelConfig[];

export type SupportedVideoModelId = (typeof OPENROUTER_VIDEO_MODELS)[number]["id"];

export const DEFAULT_VIDEO_MODEL: SupportedVideoModelId = "bytedance/seedance-2.0";

export function isSupportedModelId(value: string): value is SupportedModelId {
  return OPENROUTER_MODELS.some((model) => model.id === value);
}

export function resolveModelId(value: string | undefined): SupportedModelId {
  if (!value) return DEFAULT_MODEL;
  return isSupportedModelId(value) ? value : DEFAULT_MODEL;
}

export function chatModelSupportsImageInput(value: SupportedModelId): boolean {
  return OPENROUTER_MODELS.find((model) => model.id === value)?.supportsImageInput ?? false;
}

export function isSupportedImageModelId(value: string): value is SupportedImageModelId {
  return OPENROUTER_IMAGE_MODELS.some((model) => model.id === value);
}

export function resolveImageModelId(value: string | undefined): SupportedImageModelId {
  if (!value) return DEFAULT_IMAGE_MODEL;
  return isSupportedImageModelId(value) ? value : DEFAULT_IMAGE_MODEL;
}

export function imageModelSupportsImageInput(value: SupportedImageModelId): boolean {
  return OPENROUTER_IMAGE_MODELS.find((model) => model.id === value)?.supportsImageInput ?? false;
}

export function isSupportedVideoModelId(value: string): value is SupportedVideoModelId {
  return OPENROUTER_VIDEO_MODELS.some((model) => model.id === value);
}

export function resolveVideoModelId(value: string | undefined): SupportedVideoModelId {
  if (!value) return DEFAULT_VIDEO_MODEL;
  return isSupportedVideoModelId(value) ? value : DEFAULT_VIDEO_MODEL;
}

export function videoModelSupportsImageInput(value: SupportedVideoModelId): boolean {
  return OPENROUTER_VIDEO_MODELS.find((model) => model.id === value)?.supportsImageInput ?? false;
}
