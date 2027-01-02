import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  gatewayDraft, gatewayModelId, isGatewayId, modelProviders, normalizeProviderApiKey, providerIds,
  type GatewayDraft, type GatewayId, type GatewayProtocol, type ProviderId,
} from "../../electron/model-providers.ts";

type Variables = Readonly<Record<string, string | undefined>>;

function price(value: string | undefined, name: string) {
  if (!value?.trim()) return;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
    throw new Error(`${name} must be a positive USD rate up to 1000000.`);
  }
  return amount;
}

function gatewaySelection(env: Variables, modelId: string, imageModelId: string | null) {
  const editing = env.RIA_REAL_IMAGE_EDITING;
  if (editing && !["true", "false"].includes(editing)) throw new Error("RIA_REAL_IMAGE_EDITING must be true or false.");
  const raw = env.RIA_REAL_GATEWAY_CHECKS;
  let checks;
  try { checks = raw ? JSON.parse(raw) : undefined; }
  catch { throw new Error("Invalid RIA_REAL_GATEWAY_CHECKS JSON."); }
  const draft = gatewayDraft({
    name: "Evaluation", protocol: env.RIA_REAL_PROTOCOL as GatewayProtocol, baseURL: env.RIA_REAL_BASE_URL ?? "",
    modelId, imageModelId: imageModelId ?? undefined, checks, imageEditing: editing ? editing === "true" : undefined,
  });
  if (!draft) throw new Error("Invalid gateway. Check --protocol, --base-url, model IDs and optional capability checks.");
  // Resume only on the same normalized API root and protocol. Neither the URL
  // nor the key belongs in the evaluation file.
  const hex = createHash("sha256").update(JSON.stringify([draft.baseURL, draft.protocol])).digest("hex");
  const id: GatewayId = `gateway-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  if (env.RIA_REAL_PROVIDER !== "gateway" && env.RIA_REAL_PROVIDER !== id) throw new Error("The selected gateway changed.");
  return { ...draft, id, revision: "evaluation" };
}

/** Shared by the Node launcher and the isolated Playwright fixture. */
export function realProvider(env: Variables = process.env) {
  const selected = env.RIA_REAL_PROVIDER;
  const modelId = env.RIA_REAL_MODEL;
  const imageModelId = env.RIA_REAL_IMAGE_MODEL || null;
  if (!gatewayModelId(modelId) || (imageModelId && !gatewayModelId(imageModelId))) throw new Error("Supply an exact model ID.");
  let provider: ProviderId;
  let gateway: (GatewayDraft & { id: GatewayId; revision: string }) | undefined;
  if (selected === "gateway" || isGatewayId(selected)) {
    gateway = gatewaySelection(env, modelId, imageModelId);
    provider = gateway.id;
  } else {
    const preset = providerIds.find(id => id === selected);
    if (!preset) throw new Error(`Select --provider ${[...providerIds, "gateway"].join("|")}.`);
    if (env.RIA_REAL_BASE_URL || env.RIA_REAL_PROTOCOL || env.RIA_REAL_GATEWAY_CHECKS || env.RIA_REAL_IMAGE_EDITING) {
      throw new Error("Only --provider gateway takes a custom API root, protocol or capability checks.");
    }
    if (imageModelId && !modelProviders[preset].modes.some(mode => mode === "image")) {
      throw new Error(`${preset} does not offer image generation in RiA.`);
    }
    provider = preset;
  }
  const input = price(env.RIA_REAL_INPUT_PER_MILLION, "RIA_REAL_INPUT_PER_MILLION");
  const output = price(env.RIA_REAL_OUTPUT_PER_MILLION, "RIA_REAL_OUTPUT_PER_MILLION");
  if ((input === undefined) !== (output === undefined)) throw new Error("Set both input and output token rates.");
  const rates = input && output ? { inputPerMillion: input, outputPerMillion: output, perRequest: null } : undefined;
  const imageRate = price(env.RIA_REAL_IMAGE_PER_REQUEST, "RIA_REAL_IMAGE_PER_REQUEST");
  if (imageRate && !imageModelId) throw new Error("RIA_REAL_IMAGE_PER_REQUEST requires --image-model.");
  if (provider === "openrouter" && (rates || imageRate)) {
    throw new Error("OpenRouter uses its own quotes and charges. Clear the configured test rates.");
  }
  return { provider, modelId, imageModelId, gateway, rates, imageRate };
}

// Load just the selected preset's key. Never forward the entire file or
// automatically give a custom host a credential for a built-in service.
export function configuredRealKey(provider: ProviderId, env: Variables = process.env, root = process.cwd()) {
  let value = env.RIA_REAL_API_KEY?.trim();
  if (!value && !isGatewayId(provider)) {
    const name = modelProviders[provider].apiKeyEnv;
    value = env[name];
    for (const file of [".env.local", ".env"]) {
      if (value !== undefined) break;
      try { value = parseEnv(readFileSync(join(root, file), "utf8"))[name]; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot read ${file} for ${name}.`);
      }
    }
  }
  const key = normalizeProviderApiKey(value?.trim());
  if (key === null) throw new Error("The configured key must contain only the API key, without spaces.");
  return key;
}
