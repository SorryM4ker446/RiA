/** Public registration data shared by Electron, the renderer and the model service. */
export const modelProviders = {
  openrouter: { protocol: "chat-completions", displayName: "OpenRouter", apiKeyEnv: "OPENROUTER_API_KEY", modes: ["chat", "image", "embedding"], webSearch: true },
  deepseek: { protocol: "chat-completions", displayName: "DeepSeek", apiKeyEnv: "DEEPSEEK_API_KEY", modes: ["chat"], webSearch: true, allowUnconfiguredCatalog: true },
  openai: { protocol: "responses", baseURL: "https://api.openai.com/v1", displayName: "OpenAI", apiKeyEnv: "OPENAI_API_KEY",
    modes: ["chat", "image", "embedding"], webSearch: true, accountCatalog: true,
    probeDefaults: { imageModelId: "gpt-image-1.5", embeddingModelId: "text-embedding-3-small" } },
  anthropic: { protocol: "messages", baseURL: "https://api.anthropic.com/v1", displayName: "Anthropic", apiKeyEnv: "ANTHROPIC_API_KEY",
    modes: ["chat"], webSearch: true, accountCatalog: true, probeDefaults: {} },
} as const;

export type BuiltinProviderId = keyof typeof modelProviders;
export type ProviderId = BuiltinProviderId | GatewayId;
export const providerIds = Object.keys(modelProviders) as readonly BuiltinProviderId[];

/** A private service environment variable, never part of a renderer view. */
export function credentialRevisionEnv(id: ProviderId) {
  return "RIA_CATALOG_" + id.toUpperCase().replaceAll("-", "_");
}

// Direct tests can use a stored credential. Only an explicitly registered
// preset with a fixed API root may offer them in settings or accept them over IPC/HTTP.
export type DirectProbeId = {
  [Id in BuiltinProviderId]: (typeof modelProviders)[Id] extends { baseURL: string; probeDefaults: object } ? Id : never;
}[BuiltinProviderId];
export function supportsDirectProbe(id: BuiltinProviderId): id is DirectProbeId {
  const preset = modelProviders[id];
  return "probeDefaults" in preset && "baseURL" in preset;
}

export function canBrowseCatalog(id: ProviderId, configured: boolean) {
  if (isGatewayId(id)) return configured;
  const provider = modelProviders[id];
  return configured || Boolean(provider && "allowUnconfiguredCatalog" in provider && provider.allowUnconfiguredCatalog);
}

// Keep the existing flat settings and IPC field names, including their casing.
export const providerCredentials = providerIds.map(id => {
  const name = (id[0].toUpperCase() + id.slice(1)) as Capitalize<BuiltinProviderId>;
  return {
    id,
    ...modelProviders[id],
    input: `${id}ApiKey`,
    clear: `clear${name}ApiKey`,
    stored: `encrypted${name}ApiKey`,
    configured: `has${name}ApiKey`,
  } as const;
});

type Credential = typeof providerCredentials[number];
export type ProviderKeyInput = Partial<Record<Credential["input"], string> & Record<Credential["clear"], boolean>>;
export type ProviderKeyStatus = Record<Credential["configured"], boolean>;
export type StoredProviderKeys = Partial<Record<Credential["stored"], string>>;

export function hasAnyProviderKey(settings: ProviderKeyStatus & { gateways?: GatewayView[] }) {
  return Boolean(settings.gateways?.some(gateway => gateway.hasKey)) || providerCredentials.some(({ configured }) => settings[configured]);
}

export type GatewayId = `gateway-${string}`;
export type GatewayProtocol = "responses" | "messages" | "chat-completions";
export type GatewayChecks = Record<"basic" | "stream" | "tools" | "result" | "image", boolean | null> & {
  toolImage?: boolean | null;
};
export const maxGatewayChecks = 1000;
export function chatProbeLimit(protocol: GatewayProtocol) {
  return protocol === "chat-completions" ? 5 : 6;
}
type GatewayFields = {
  name: string;
  baseURL: string;
  protocol: GatewayProtocol;
  modelId?: string;
  imageModelId?: string;
  imageEditing?: boolean;
  embeddingModelId?: string;
  modelChecks?: { modelId: string; checks: GatewayChecks }[];
};
export type GatewayView = GatewayFields & { id: GatewayId; revision: string; hasKey: boolean };
export type GatewayDraft = GatewayFields & { id?: GatewayId; revision?: string; apiKey?: string; checks?: GatewayChecks };
export type GatewayChange = {
  action: "save"; draft: GatewayDraft;
  /** When present, draft holds edits for the saved account and this holds only tests with the typed key. */
  testedWithKey?: Pick<GatewayDraft, "modelChecks" | "imageEditing">;
} | { action: "delete"; id: GatewayId; revision: string };

export function isGatewayId(value: unknown): value is GatewayId {
  return typeof value === "string" && /^gateway-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

export function gatewayPath(protocol: GatewayProtocol) {
  return protocol === "messages" ? "/messages" : protocol === "responses" ? "/responses" : "/chat/completions";
}

export function gatewayBaseURL(value: string): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\\?#@]|\p{Cc}/u.test(value) || !/^https?:\/\/[^/]/i.test(value.trim())) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return null;
    const base = url.href.replace(/\/+$/, "");
    return /\/(?:messages|responses|chat\/completions|embeddings|images\/(?:generations|edits))$/i.test(base) || base.length > 2048 ? null : base;
  } catch {
    return null;
  }
}

export function gatewayModelId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\s\p{Cc}]/u.test(value);
}

const apiKeyPattern = /^[!-~]{1,4096}$/;

/** An untouched field can use the stored key. Invalid replacements must never fall back to it. */
export function normalizeProviderApiKey(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") return null;
  const key = value.trim();
  return apiKeyPattern.test(key) ? key : null;
}

// Reconstruct the whitelisted fields at both the IPC and local service boundaries.
export function gatewayDraft(value: GatewayDraft): GatewayDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, revision, protocol, checks } = value;
  if ((id !== undefined || revision !== undefined) && (!isGatewayId(id) || typeof revision !== "string" || !revision || revision.length > 80)) return null;
  const name = typeof value.name === "string" && value.name.trim();
  const baseURL = gatewayBaseURL(value.baseURL);
  if (!name || name.length > 80 || /\p{Cc}/u.test(name) || !baseURL || !["messages", "responses", "chat-completions"].includes(protocol)) return null;
  const result: GatewayDraft = { ...(id && { id, revision }), name, baseURL, protocol };
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== "string" || !apiKeyPattern.test(value.apiKey)) return null;
    result.apiKey = value.apiKey;
  }
  for (const key of ["modelId", "imageModelId", "embeddingModelId"] as const) {
    const model = value[key];
    if (model === undefined) continue;
    if (!gatewayModelId(model) || (protocol === "messages" && key !== "modelId")) return null;
    result[key] = model;
  }
  if (value.imageEditing !== undefined) {
    if (!result.imageModelId || typeof value.imageEditing !== "boolean") return null;
    result.imageEditing = value.imageEditing;
  }
  // Earlier desktop settings carried a single receipt for the selected ID.
  if (checks !== undefined && (value.modelChecks !== undefined || !result.modelId)) return null;
  const rows = checks === undefined ? value.modelChecks : [{ modelId: result.modelId, checks }];
  if (rows !== undefined) {
    if (!Array.isArray(rows) || rows.length > maxGatewayChecks) return null;
    const ids = new Set<string>();
    for (const row of rows) {
      if (!gatewayModelId(row?.modelId) || ids.has(row.modelId) || !row.checks
        || typeof row.checks !== "object" || Array.isArray(row.checks)) return null;
      ids.add(row.modelId);
      const { basic, stream, tools, result: returned, image, toolImage } = row.checks;
      if (![basic, stream, tools, returned, image].every(v => v === null || typeof v === "boolean")) return null;
      if (toolImage != null && typeof toolImage !== "boolean") return null;
      (result.modelChecks ??= []).push({ modelId: row.modelId, checks: {
        basic, stream, tools, result: returned, image, ...(toolImage !== undefined && { toolImage }),
      } });
    }
  }
  return result;
}
