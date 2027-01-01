import type { GatewayProtocol } from "../../../../electron/model-providers";
import type { EmbeddingModel, ImageModel, LanguageModel } from "ai";
import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart, SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { ImageConstraints, LibraryMode, ModelRef, ProviderId, ReasoningCapability } from "@/lib/models/preferences-schema";
import type { CatalogPriceInfo } from "@/lib/models/catalog-prices";

// The AI SDK names these by version rather than a stable alias. Deriving the
// versioned shape keeps a provider adapter typed without pinning the
// application to one provider's idea of a model object.
export type LanguageModelV3 = Extract<LanguageModel, { specificationVersion: "v3" }>;
export type ImageModelV3 = Extract<ImageModel, { specificationVersion: "v3" }>;
export type EmbeddingModelV3 = Extract<EmbeddingModel, { specificationVersion: "v3" }>;
export type ProviderAccessFailure = "key" | "model";

export class EmbeddingResponseError extends Error {
  constructor(
    readonly measurement: Pick<Awaited<ReturnType<EmbeddingModelV3["doEmbed"]>>, "usage" | "providerMetadata">,
    readonly statusCode?: number,
    readonly accessFailure?: ProviderAccessFailure,
  ) {
    super("Invalid embedding batch");
  }
}

type ImageMeasurement = Pick<Awaited<ReturnType<ImageModelV3["doGenerate"]>>, "usage" | "providerMetadata">;

/** Preserve the HTTP outcome and measured charge even when the image cannot be used. */
export class ImageResponseError extends Error {
  constructor(
    readonly statusCode: number | undefined,
    readonly measurement: ImageMeasurement = {},
    /** The request may have reached generation, but no reliable billing outcome arrived. */
    readonly billingUncertain = false,
    readonly accessFailure?: ProviderAccessFailure,
  ) {
    super("Image provider returned no usable image");
  }
}

/** Whether the model should reason before answering, and how hard. */
export type ReasoningPreference = { enabled: boolean; effort: "low" | "high" | "max" | null };

/** A generator listed as chat. Output modalities describe provider data, including unsupported outputs. */
export type CatalogGenerator = { modelId: string; outputs: ("image" | "video")[] };

/** A model as the provider's own catalog describes it, before the user adds it. */
export type CatalogModel = {
  providerId: ProviderId;
  modelId: string;
  /** A manual chat entry absent from an otherwise successful directory. */
  unlisted?: true;
  name: string;
  description: string;
  modes: LibraryMode[];
  /**
   * What this application can actually do with the model. It is deliberately
   * not the same question as what the provider offers: a model can accept
   * images upstream while the adapter here has no verified encoding for them,
   * and claiming otherwise would surface the gap as a failed request.
   */
  supportsImageInput: boolean;
  supportsToolImageInput?: boolean;
  supportsWebSearch?: boolean;
  /** What the provider's own catalog claims, kept for comparison. */
  providerSupportsImageInput?: boolean;
  endpointImageInput: boolean | null;
  imageConstraints?: ImageConstraints;
  supportsTools: boolean;
  /** A partial catalog can omit the parameter list. It cannot revoke a saved capability. */
  toolsUnspecified?: boolean;
  /** For a chat row: what the model outputs, as the catalog said. Rows cached before this was kept have none. */
  outputs?: string[];
  /** The provider runs its own web search for this model, at extra cost. */
  providerSearch: boolean;
  /** Null when the catalog says the model does not reason; absent when it has not said. */
  reasoning?: ReasoningCapability | null;
  contextLength: number | null;
  maxOutputTokens?: number | null;
  pricing: Record<string, string>;
  priceInfo?: CatalogPriceInfo;
};

/**
 * Why a catalog could not be read. Carried as a reason rather than a message so
 * the interface can tell "the provider is briefly unreachable" apart from "the
 * stored credential was rejected" — they look identical in a raw fetch and call
 * for different user action. Messages are built once, in the interface
 * language, where the provider and mode names are known.
 */
export type CatalogFailureReason =
  | "http"
  | "unauthorized"
  | "timeout"
  | "tooLarge"
  | "empty"
  | "notJson"
  | "invalidShape"
  | "emptyCatalog"
  | "network";

export class CatalogFetchError extends Error {
  constructor(readonly reason: CatalogFailureReason, readonly detail?: string, readonly rejectedKey = false) {
    super(detail ?? reason);
  }
}

/** The adapter declares the wire protocol and any SDK-specific translation.
 * By default we expect native events. A normalized implementation owns
 * assembly itself, while any raw receipts it supplies still get checked. */
export type ChatTransport = {
  protocol: GatewayProtocol;
  sdkFormat?: "openrouter" | "normalized";
};

type ModelFactories = {
  createChatModel: (modelId: string) => LanguageModelV3;
  createImageModel?: (modelId: string) => ImageModelV3;
  createEmbeddingModel?: (modelId: string) => EmbeddingModelV3;
};

/** A fixed-endpoint adapter bound to a proposed key for one settings check. */
export type ModelProbe = ModelFactories & {
  fetchCatalog: (signal: AbortSignal) => Promise<{ models: Pick<CatalogModel, "modelId" | "modes">[] }>;
  supportsModel: (id: string, mode: LibraryMode) => boolean;
};

/** Private protocol data for consecutive tool steps of the same request.
 * A model change discards the previous history before preparing the new input. */
export type ToolHistory = (ref: ModelRef, params: LanguageModelV3CallOptions) => {
  prompt: LanguageModelV3CallOptions["prompt"];
  generated(result: LanguageModelV3GenerateResult): void;
  raw(event: unknown): void;
  observe(part: LanguageModelV3StreamPart): void;
  completed(): void;
} | undefined;

/**
 * Adapter for catalog discovery and model construction. The client wraps
 * each attempt with library membership and accounting checks. Replay,
 * billing and provider-hosted search have separate protocol contracts.
 */
export type ModelProvider = ChatTransport & ModelFactories & {
  revision?: string;
  manualModels?: (mode: LibraryMode) => CatalogModel[];
  id: ProviderId;
  displayName: string;
  /** Shape a catalog row id must have before it can be trusted for this provider. */
  isTrustedModelId: (value: unknown) => boolean;
  /**
   * The library modes this provider can serve at all. A provider with no image
   * endpoint declares that here, so the page and the selectors never offer a
   * mode that would fail at call time.
   */
  offeredModes: readonly LibraryMode[];
  /** Whether this instance holds the credentials the provider needs. */
  isConfigured: () => boolean;
  /**
   * Translates the workspace's reasoning preference into this provider's own
   * request options for one model. Absent when the provider has no notion of
   * it, which is what keeps the preference from being guessed at by the call
   * sites.
   */
  reasoningOptions?: (preference: ReasoningPreference, model?: { reasoning?: ReasoningCapability | null } | null) => SharedV3ProviderOptions | undefined;
  /** Reads one mode's catalog. Throws `CatalogFetchError`, never a raw fetch error. */
  /**
   * generators: models a chat catalog lists (they also write text) whose purpose is making pictures or
   * video. They are not chat models; a library entry that took one in as one is corrected from this.
   */
  fetchCatalog: (mode: LibraryMode, signal: AbortSignal) => Promise<{ models: CatalogModel[]; invalidRows: number; generators?: CatalogGenerator[] }>;
  createProbe?: (apiKey: string) => ModelProbe;
  createToolHistory?: () => ToolHistory;
  /** Capability a single endpoint has that the catalog row cannot express. */
  probeImageInput?: (modelId: string) => Promise<boolean | null>;
};
