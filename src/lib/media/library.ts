import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "@/db";
import { withVideoReferences } from "./video-references";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { pageResult, readPageOptions } from "@/lib/server/pagination";
import { getMediaAsset } from "@/lib/media/storage";
import { mediaUrl } from "@/lib/media/message-codec";
import { readGenerationRecipe, recipeModelRef } from "@/lib/media/generation-recipe";
import { getModelPreferences } from "@/lib/models/preferences";
import { savedLibraryModel } from "@/lib/models/preferences-schema";
import { modelAccessError, providerNameOf, type ProviderFix } from "@/lib/models/provider-errors";
import { getModelProvider } from "@/lib/models/providers";
import { imageConstraintError } from "./limits";

const filters = z.strictObject({ type: z.enum(["all", "image", "video"]).default("all"), kind: z.enum(["all", "attachment", "generated-image", "generated-video"]).default("all"), usage: z.enum(["all", "referenced", "unused"]).default("all") });
export async function listMediaLibrary(params: URLSearchParams) {
  for (const key of new Set(params.keys())) if (params.getAll(key).length > 1) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.duplicateQuery") });
  const pagination = new URLSearchParams();
  for (const key of ["cursor", "limit"]) if (params.has(key)) pagination.set(key, params.get(key)!);
  const query = filters.parse(Object.fromEntries([...params].filter(([key]) => !["cursor", "limit"].includes(key))));
  const scope = `media:${createHash("sha256").update(JSON.stringify([query])).digest("hex")}`;
  const options = readPageOptions(pagination, scope, 24);
  const cursor = options.cursor;
  const rows = await withVideoReferences(tx => tx.mediaAsset.findMany({ where: {
    deletedAt: null,
    ...(query.type === "all" ? { OR: [{ mediaType: { startsWith: "image/" } }, { mediaType: { startsWith: "video/" } }] } : { mediaType: { startsWith: `${query.type}/` } }),
    ...(query.kind === "all" ? {} : { kind: query.kind }),
    AND: [
      ...(query.usage === "unused" ? [{ references: { none: {} }, usedByGenerations: { none: {} } }] : query.usage === "referenced" ? [{ OR: [{ references: { some: {} } }, { usedByGenerations: { some: {} } }] }] : []),
      ...(cursor ? [{ OR: [{ createdAt: { lt: cursor.date } }, { createdAt: cursor.date, id: { lt: cursor.id } }] }] : []),
    ],
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: options.limit + 1,
  select: { id: true, mediaType: true, byteSize: true, kind: true, modelId: true, description: true, createdAt: true, _count: { select: { references: true, usedByGenerations: true } } } }));
  const page = pageResult(rows, options, scope, row => row.createdAt);
  return { ...page, data: page.data.map(({ _count, ...asset }) => ({ ...asset, url: mediaUrl(asset.id), referenceCount: _count.references + _count.usedByGenerations })) };
}

export async function getMediaDetail(id: string) {
  const asset = await getMediaAsset(id);
  const recipe = readGenerationRecipe(asset.generation);
  const [source, references, consumers, count] = await withVideoReferences(tx => Promise.all([
    asset.sourceChatId ? tx.chat.findFirst({ where: { id: asset.sourceChatId }, select: { id: true, title: true, archived: true } }) : null,
    tx.messageMedia.findMany({ where: { assetId: id }, take: 10, orderBy: { messageId: "asc" }, select: { message: { select: { id: true, chat: { select: { id: true, title: true, archived: true } } } } } }),
    tx.mediaGenerationInput.findMany({ where: { inputAssetId: id }, take: 10, orderBy: { assetId: "asc" }, select: { assetId: true } }),
    tx.mediaAsset.findUniqueOrThrow({ where: { id }, select: { _count: { select: { references: true, usedByGenerations: true } } } }),
  ]));
  let regenerationUnavailable: string | null = null;
  let regenerationFix: ProviderFix | undefined;
  if (asset.kind === "generated-video" || asset.mediaType.startsWith("video/") || recipe?.type === "video") {
    regenerationUnavailable = t("lib.media.videoGenerationRemoved");
  } else if (!recipe || asset.kind !== "generated-image" || !asset.mediaType.startsWith("image/")) regenerationUnavailable = t("lib.media.regenerateNoRecipe");
  else {
    const model = savedLibraryModel(await getModelPreferences(), recipe.type, recipeModelRef(recipe));
    if (!model) regenerationUnavailable = t("lib.media.regenerateModelGone");
    else if (model.accessDenied?.image) {
      regenerationUnavailable = modelAccessError(model.accessDenied.image, model).message;
      regenerationFix = model.accessDenied.image === "key" ? "apiKeys" : "models";
    } else if (!getModelProvider(model.providerId).isConfigured()) {
      regenerationUnavailable = t("lib.models.providerNotConfigured");
      regenerationFix = "apiKeys";
    }
    else {
      const ids = [...new Set(recipe.inputImages.map(image => image.assetId))];
      if (await db.mediaAsset.count({ where: { id: { in: ids }, deletedAt: null } }) !== ids.length) regenerationUnavailable = t("lib.media.regenerateRefsGone");
      else if (ids.length > 0 && model.endpointImageInput !== true) regenerationUnavailable = t("lib.media.regenerateNoEndpoint");
      else regenerationUnavailable = imageConstraintError(model.imageConstraints, recipe.inputImages.length - (recipe.maskIndex !== undefined ? 1 : 0));
    }
  }
  const modelProvider = asset.modelProvider ?? (recipe ? recipeModelRef(recipe).providerId : null);
  return { id: asset.id, url: mediaUrl(id), mediaType: asset.mediaType, byteSize: asset.byteSize, kind: asset.kind, modelId: asset.modelId, description: asset.description, createdAt: asset.createdAt, generation: recipe,
    modelProvider, modelProviderName: providerNameOf(modelProvider ?? undefined) ?? modelProvider,
    sourceChat: source, references: references.map(ref => ({ messageId: ref.message.id, chat: ref.message.chat })), usedByGenerations: consumers.map(ref => ref.assetId),
    messageReferenceCount: count._count.references, generationReferenceCount: count._count.usedByGenerations,
    regenerationUnavailable, ...(regenerationFix && { regenerationFix }) };
}
