import { isGatewayId, modelProviders } from "../../../electron/model-providers";
import { tf } from "@/lib/locale";
import { imageModelUnavailable } from "@/lib/media/limits";
import { isModelModeAvailable, type LibraryMode, type ModelAccessIssue, type ModelLibraryItem, type ModelRef } from "@/lib/models/preferences-schema";

type Choice = ModelRef & { name: string; unavailableModes?: readonly LibraryMode[]; unconfigured?: true; accessDenied?: ModelLibraryItem["accessDenied"] };

export function modelAccessHint(reason: ModelAccessIssue, model: string) {
  return tf(reason === "unconfigured" ? "models.access.missing" : reason === "key" ? "models.access.key" : "models.access.denied", { model });
}

/** A saved selection must meet the same requirements as a new one. */
export function isModelSelectable(item: ModelLibraryItem, mode: LibraryMode) {
  return isModelModeAvailable(item, mode)
    && (mode !== "image" || !imageModelUnavailable(item.imageConstraints, item.endpointImageInput));
}

/** Gateway names already include the ID unless the catalog label was shortened. */
export function needsModelId({ name, modelId }: Pick<Choice, "name" | "modelId">) {
  return name !== modelId && !name.endsWith(" · " + modelId);
}

/** A catalog display name can be shared by multiple gateways and snapshots. */
export function modelChoiceLabels(choices: readonly Choice[], mode?: LibraryMode) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const providerNames = new Set<string>();
  const snapshots = new Set<string>();
  for (const item of choices) {
    const key = item.providerId + ":" + item.name;
    if (names.has(item.name)) duplicates.add(item.name);
    if (providerNames.has(key)) snapshots.add(key);
    names.add(item.name);
    providerNames.add(key);
  }
  return (item: Choice) => {
    let label = item.name;
    if (duplicates.has(item.name)) {
      label += " · " + (isGatewayId(item.providerId) ? item.providerId.slice(-8) : modelProviders[item.providerId].displayName);
      if (snapshots.has(item.providerId + ":" + item.name)) label += " · " + item.modelId;
    }
    if (mode && item.unavailableModes?.includes(mode)) return tf("models.connectionUnavailable", { model: label });
    if (mode && item.unconfigured) return tf("models.access.missingLabel", { model: label });
    const reason = mode && item.accessDenied?.[mode];
    return reason ? tf(reason === "key" ? "models.access.keyLabel" : "models.access.deniedLabel", { model: label }) : label;
  };
}
