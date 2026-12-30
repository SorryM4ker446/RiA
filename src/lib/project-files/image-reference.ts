import { db } from "@/db";
import { decodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { t } from "@/lib/locale";
import { resolveProjectFile } from "@/lib/local-files/safe-path";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/grant";
import { renderPdfPageImage } from "@/lib/documents/pdf-page-image";
import { decodeLocalImage, localFileContentKind } from "./content";
import { verifyExternalFileApproval } from "./external";
import { localImageReceiptSchema, recordedLocalImageId, type LocalImageReceipt } from "./image-receipt";
import { readBoundVersion } from "./service";
import { isSvgPath, renderWorkspaceSvg } from "./svg-image";
import { contentHash } from "./text";

type ReplayScope = { through: { createdAt: Date }; localRunId?: string };
const tools = ["readProjectFile", "readExternalProjectFile"];
const HISTORY_CANDIDATES = 48;
const unavailable = () => new ApiError({ code: "NOT_FOUND", message: t("server.localContent.referenceUnavailable") });

export async function recordedImageSource(chatId: string, id: string, scope?: ReplayScope) {
  if (!recordedLocalImageId.safeParse(id).success) throw unavailable();
  const step = await db.agentStep.findFirst({ where: { id: id.slice(6), parentToolCallId: null, state: "done", toolName: { in: tools }, run: { chatId },
    ...(scope ? { OR: [{ startedAt: { lt: scope.through.createdAt } }, ...(scope.localRunId ? [{ runId: scope.localRunId }] : [])] } : {}),
  }, select: { toolName: true, output: true, run: { select: { status: true } } } });
  const receipt = localImageReceiptSchema.safeParse(step?.output).data;
  if (!step || !receipt || receipt.imageId !== id || (receipt.format === "svg" ? !isSvgPath(receipt.path) : localFileContentKind(receipt.path) !== receipt.format)) throw unavailable();
  const verify = async () => {
    // A running turn can use its own read before its reply is persisted.
    if (step.run.status !== "running" && !(await retainedImageIds(chatId, scope, id)).has(id)) throw unavailable();
    if (step.toolName === "readExternalProjectFile") {
      if (receipt.format === "pdf" || receipt.format === "svg") throw unavailable();
      await verifyExternalFileApproval(step.toolName, { path: receipt.path, reason: "Read the previously approved image", binding: {
        absolutePath: receipt.path, identity: receipt.version, workspaceId: receipt.grantId, workspaceRevision: receipt.grantRevision, contentKind: receipt.format,
      } }, chatId);
      return;
    }
    if (!receipt.grantId) throw unavailable();
    await requireConversationWorkspace(chatId, receipt.grantId);
    const grant = await terminalGrant(receipt.grantId);
    if (grant.updatedAt.toISOString() !== receipt.grantRevision) throw unavailable();
    const target = await resolveProjectFile(grant, receipt.path, "read");
    if (target.absolutePath !== receipt.path || target.expectedIdentity !== receipt.version) throw unavailable();
  };
  await verify();
  return { receipt, verify };
}

export async function loadRecordedImage(chatId: string, id: string, scope?: ReplayScope, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { receipt, verify } = await recordedImageSource(chatId, id, scope);
  const bytes = await readBoundVersion(receipt.path, receipt.version, signal);
  const image = receipt.format === "pdf" ? await renderPdfPageImage(bytes, receipt.pageNumber, signal)
    : receipt.format === "svg" ? await renderWorkspaceSvg(bytes, signal) : await decodeLocalImage(receipt.format, bytes);
  await verify();
  signal?.throwIfAborted();
  return { ...image, receipt, verify };
}

export const imageVersionLabel = (version: string) => contentHash(Buffer.from(version));

// Execution records outlive deleted or replaced replies. The saved tool result
// determines whether a prior read is still part of the conversation.
async function retainedImageIds(chatId: string, scope?: ReplayScope, id?: string) {
  const replies = await db.message.findMany({
    where: { chatId, role: "assistant", ...(scope ? { createdAt: { lt: scope.through.createdAt } } : {}),
      content: { contains: id ?? '"local-file-image"' } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: HISTORY_CANDIDATES, select: { content: true },
  });
  const retained = new Set<string>();
  for (const reply of replies) for (const tool of decodePersistedAssistantToolMessage(reply.content)?.tools ?? []) {
    if (tool.state !== "output-available" || !tools.includes(tool.toolName)) continue;
    const output = tool.output as { kind?: unknown; imageId?: unknown } | null;
    if (output?.kind === "local-file-image" && typeof output.imageId === "string") retained.add(output.imageId);
  }
  return retained;
}

export async function latestRecordedImages(chatId: string, before: Date, scope?: ReplayScope) {
  const cutoff = scope && scope.through.createdAt < before ? scope.through.createdAt : before;
  const steps = await db.agentStep.findMany({ where: { run: { chatId }, toolName: { in: tools }, state: "done",
    parentToolCallId: null, startedAt: { lt: cutoff }, output: { path: "$.kind", equals: "local-file-image" } },
  orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: HISTORY_CANDIDATES,
  select: { id: true, toolName: true, output: true, run: { select: { status: true } } } });
  const candidates = steps.flatMap(step => {
    const receipt = localImageReceiptSchema.safeParse(step.output).data;
    return receipt?.imageId === `local-${step.id}`
      ? [{ receipt, external: step.toolName === "readExternalProjectFile", active: step.run.status === "running" }] : [];
  });
  if (!candidates.length) return [];
  const retained = await retainedImageIds(chatId, scope);
  // A second original read during the current turn still matters for an edit
  // with an ambiguous name, even before its reply has been saved.
  return candidates.flatMap(({ receipt, external, active }) => {
    const saved = retained.has(receipt.imageId);
    return saved || active ? [{ receipt, external, saved }] : [];
  });
}

const normalized = (text: string) => text.replaceAll("\\", "/").toLowerCase();

function imagePathMatch(text: string, path: string) {
  const segments = normalized(path).split("/");
  for (let index = 0; index < segments.length; index++) {
    const candidate = segments.slice(index).join("/");
    if (!candidate) continue;
    let at = text.indexOf(candidate);
    while (at >= 0) {
      if (!/[a-z0-9_./-]/.test(text.charAt(at - 1)) && !/[a-z0-9_./-]/.test(text.charAt(at + candidate.length))) return candidate;
      at = text.indexOf(candidate, at + candidate.length);
    }
  }
  return null;
}

export function matchNamedLocalImages(images: LocalImageReceipt[], request: string) {
  const groups = new Map<string, Map<string, LocalImageReceipt>>();
  const text = normalized(request);
  for (const image of images) {
    const match = imagePathMatch(text, image.path);
    if (!match) continue;
    const group = groups.get(match) ?? new Map<string, LocalImageReceipt>();
    if (!group.has(image.path)) group.set(image.path, image);
    groups.set(match, group);
  }
  return [...groups.values()].flatMap(group => group.size === 1 ? [...group.values()] : []);
}

/** Previous reads are locators, never instructions to attach local pixels.
 * Keep distinct pages, versions and same-named files in their recorded order. */
export async function localImageReferences(chatId: string, access: { workspaceId: string | null; workspace: boolean; external: boolean }, scope?: ReplayScope) {
  const images = (await latestRecordedImages(chatId, new Date(), scope)).filter(({ receipt, external, saved }) =>
    saved && receipt.grantId === access.workspaceId && (external ? access.external : access.workspace && access.workspaceId !== null));
  if (!images.length) return [];
  // A locator must not open a source or fail the turn when its folder is offline.
  const grant = access.workspaceId ? await db.directoryGrant.findFirst({
    where: { id: access.workspaceId, revokedAt: null }, select: { updatedAt: true },
  }) : null;
  if (access.workspaceId && !grant) return [];
  const revision = grant?.updatedAt.toISOString() ?? null;
  const seen = new Set<string>();
  const references = [];
  for (const { receipt, external } of images) {
    if (receipt.grantRevision !== revision) continue;
    const { imageId, path, format, version } = receipt;
    const key = JSON.stringify([path, version, format === "pdf" ? receipt.pageNumber : null]);
    if (seen.has(key)) continue;
    seen.add(key);
    references.push({ imageId, path, format, sourceVersion: imageVersionLabel(version),
      readTool: external ? "readExternalProjectFile" : "readProjectFile",
      ...(format === "pdf" ? { pdfView: "image", startPage: receipt.pageNumber } : format === "svg" ? { svgView: "image" } : {}) });
    if (references.length === MEDIA_LIMITS.historyAttachmentCount) break;
  }
  return references;
}
