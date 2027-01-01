import { isGatewayId, type BuiltinProviderId, type DirectProbeId, type modelProviders } from "../../../../electron/model-providers";
import { gatewayProvider, configuredGateways } from "./gateway";
import { providerIds, providerIdSchema } from "@/lib/models/preferences-schema";
import { anthropicProvider } from "./anthropic";
import { openaiProvider } from "./openai";
import { deepseekProvider } from "@/lib/models/providers/deepseek";
import { openRouterProvider } from "@/lib/models/providers/openrouter";
import type { ModelProbe, ModelProvider } from "@/lib/models/providers/types";

export * from "@/lib/models/providers/types";
export { DEEPSEEK_BASE_URL, DEEPSEEK_CAPABILITY_RULES, defaultThinking } from "@/lib/models/providers/deepseek";

type Preset<Id extends BuiltinProviderId> = (typeof modelProviders)[Id];
type RequiredFactories<Id extends BuiltinProviderId> = Required<Pick<ModelProvider,
  `create${Capitalize<Preset<Id>["modes"][number]>}Model`>>;

// Every mode advertised to the desktop needs a matching implementation,
// including the one-shot checks enabled by a fixed-endpoint preset.
type RegisteredProvider<Id extends BuiltinProviderId> = ModelProvider & RequiredFactories<Id> & {
  id: Id;
  protocol: Preset<Id>["protocol"];
  offeredModes: Preset<Id>["modes"];
} & (Id extends DirectProbeId ? { createProbe: (key: string) => ModelProbe & RequiredFactories<Id> } : unknown);

const providers: { [Id in BuiltinProviderId]: RegisteredProvider<Id> } = {
  openrouter: openRouterProvider,
  deepseek: deepseekProvider,
  openai: openaiProvider,
  anthropic: anthropicProvider,
};

export function getModelProvider(providerId: DirectProbeId): ModelProvider & { createProbe: (key: string) => ModelProbe };
export function getModelProvider(providerId: string): ModelProvider;
export function getModelProvider(providerId: string): ModelProvider {
  const parsed = providerIdSchema.safeParse(providerId);
  if (!parsed.success) throw new Error(`Unknown model provider: ${providerId}`);
  return isGatewayId(parsed.data) ? gatewayProvider(parsed.data) : providers[parsed.data];
}

export function listModelProviders(): ModelProvider[] {
  return [...providerIds.map(id => providers[id]), ...Array.from(configuredGateways().values(), gateway => gatewayProvider(gateway.id, gateway))];
}
