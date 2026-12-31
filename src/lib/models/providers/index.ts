import { isGatewayId, type BuiltinProviderId } from "../../../../electron/model-providers";
import { gatewayProvider, configuredGateways } from "./gateway";
import { providerIds, providerIdSchema } from "@/lib/models/preferences-schema";
import { anthropicProvider } from "./anthropic";
import { openaiProvider } from "./openai";
import { deepseekProvider } from "@/lib/models/providers/deepseek";
import { openRouterProvider } from "@/lib/models/providers/openrouter";
import type { ModelProvider } from "@/lib/models/providers/types";

export * from "@/lib/models/providers/types";
export { DEEPSEEK_BASE_URL, DEEPSEEK_CAPABILITY_RULES, defaultThinking } from "@/lib/models/providers/deepseek";

// A persisted provider must have exactly one adapter with the same identity.
const providers: { [Id in BuiltinProviderId]: ModelProvider & { id: Id } } = {
  openrouter: openRouterProvider,
  deepseek: deepseekProvider,
  openai: openaiProvider,
  anthropic: anthropicProvider,
};

export function getModelProvider(providerId: string): ModelProvider {
  const parsed = providerIdSchema.safeParse(providerId);
  if (!parsed.success) throw new Error(`Unknown model provider: ${providerId}`);
  return isGatewayId(parsed.data) ? gatewayProvider(parsed.data) : providers[parsed.data];
}

export function listModelProviders(): ModelProvider[] {
  return [...providerIds.map(id => providers[id]), ...Array.from(configuredGateways().values(), gateway => gatewayProvider(gateway.id, gateway))];
}
