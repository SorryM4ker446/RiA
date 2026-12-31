import { t } from "@/lib/locale";
import { gatewayBaseURL, gatewayDraft, gatewayModelId, providerCredentials, type GatewayChange, type GatewayDraft, type GatewayView } from "../../../electron/model-providers";

export const newGatewayId = "new-gateway";
export type GatewayEdit = {
  draft: GatewayDraft;
  remove: boolean;
  /** Only receipts for the saved destination and key, never the key itself. */
  savedTargetChecks?: Pick<GatewayDraft, "modelChecks" | "imageEditing">;
};

export function gatewayEdit(saved?: GatewayView): GatewayEdit {
  if (!saved) return { draft: { name: "", protocol: "responses", baseURL: "" }, remove: false };
  const { id, revision, name, protocol, baseURL, modelId, imageModelId, imageEditing, embeddingModelId, modelChecks } = saved;
  return { draft: { id, revision, name, protocol, baseURL, modelId, imageModelId, imageEditing, embeddingModelId, modelChecks }, remove: false };
}

export function gatewayForm(edit: GatewayEdit, gateways: GatewayView[]) {
  const { draft, remove } = edit;
  const saved = gateways.find(item => item.id === draft.id);
  const name = draft.name.trim();
  const baseURL = gatewayBaseURL(draft.baseURL);
  const { protocol, apiKey, modelId, imageModelId, imageEditing, embeddingModelId, modelChecks } = draft;
  const replacing = !!saved && (baseURL !== saved.baseURL || saved.protocol !== protocol);
  const needsKey = !saved?.hasKey || replacing;
  // Preserve edits to the original account across a temporary target change.
  // An explicitly cleared receipt must not fall back to its on-disk value.
  const usingSavedKey = !replacing && !apiKey;
  const savedTargetChecks = saved && {
    modelChecks: usingSavedKey ? modelChecks : edit.savedTargetChecks?.modelChecks,
    imageEditing: usingSavedKey && imageModelId === saved.imageModelId ? imageEditing : edit.savedTargetChecks?.imageEditing,
  };
  const taken = (value: string) => value.toLowerCase() === name.toLowerCase();
  const duplicate = providerCredentials.some(item => taken(item.displayName))
    || gateways.some(item => item.id !== draft.id && taken(item.name));
  const modelError = (id?: string) => id && !gatewayModelId(id) ? t("settings.gateway.invalidModel") : null;
  const errors = {
    name: duplicate ? t("settings.gateway.duplicate") : null,
    baseURL: draft.baseURL && !baseURL ? t("settings.gateway.invalidURL") : null,
    apiKey: apiKey && !/^[!-~]+$/.test(apiKey) ? t("settings.gateway.invalidKey") : null,
    modelId: modelError(modelId),
    imageModelId: modelError(imageModelId),
    embeddingModelId: modelError(embeddingModelId),
  };
  const payload = duplicate || (needsKey && !apiKey) ? null : gatewayDraft({
    ...draft, modelChecks: undefined,
    ...(protocol === "messages" && { imageModelId: undefined, imageEditing: undefined, embeddingModelId: undefined }),
  });
  const change: GatewayChange | undefined = remove && saved
    ? { action: "delete", id: saved.id, revision: saved.revision }
    : payload ? { action: "save", draft: { ...payload, ...(modelChecks?.length && { modelChecks }) } } : undefined;
  const changed = remove || !saved || replacing || draft.name !== saved.name || !!apiKey
    || draft.baseURL !== saved.baseURL || modelId !== saved.modelId || modelChecks !== saved.modelChecks
    || imageEditing !== saved.imageEditing || imageModelId !== saved.imageModelId || embeddingModelId !== saved.embeddingModelId;
  return { draft, remove, saved, savedTargetChecks, needsKey, replacing, errors, payload, change, changed };
}
