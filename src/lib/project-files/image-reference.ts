import { db } from "@/db";
import { t } from "@/lib/locale";
import { resolveProjectFile } from "@/lib/local-files/safe-path";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { renderPdfPageImage } from "@/lib/documents/pdf-page-image";
import { decodeLocalImage, localFileContentKind } from "./content";
import { verifyExternalFileApproval } from "./external";
import { localImageReceiptSchema, recordedLocalImageId, type LocalImageReceipt } from "./image-receipt";
import { readBoundVersion } from "./service";
import { isSvgPath, renderWorkspaceSvg } from "./svg-image";

type ReplayScope = { through: { createdAt: Date }; localRunId?: string };
const tools = ["readProjectFile", "readExternalProjectFile"];
const unavailable = () => new ApiError({ code: "NOT_FOUND", message: t("server.localContent.referenceUnavailable") });

export async function recordedImageSource(chatId: string, id: string, scope?: ReplayScope) {
  if (!recordedLocalImageId.safeParse(id).success) throw unavailable();
  const step = await db.agentStep.findFirst({ where: { id: id.slice(6), state: "done", toolName: { in: tools }, run: { chatId },
    ...(scope ? { OR: [{ startedAt: { lt: scope.through.createdAt } }, ...(scope.localRunId ? [{ runId: scope.localRunId }] : [])] } : {}),
  }, select: { toolName: true, output: true } });
  const receipt = localImageReceiptSchema.safeParse(step?.output).data;
  if (!receipt || receipt.imageId !== id || (receipt.format === "svg" ? !isSvgPath(receipt.path) : localFileContentKind(receipt.path) !== receipt.format)) throw unavailable();
  const verify = async () => {
    if (step?.toolName === "readExternalProjectFile") {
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

export function imageReceiptForModel(receipt: LocalImageReceipt) {
  const { imageId, path, width, height, format, frame } = receipt;
  return { imageId, path, width, height, format, frame,
    ...(receipt.format === "pdf" ? { pageNumber: receipt.pageNumber, totalPages: receipt.totalPages } : {}) };
}

export async function latestRecordedImages(chatId: string, before: Date, scope?: ReplayScope) {
  const steps = await db.agentStep.findMany({ where: { run: { chatId }, toolName: { in: tools }, state: "done",
    startedAt: { lt: scope && scope.through.createdAt < before ? scope.through.createdAt : before } },
  orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 48, select: { toolName: true, output: true } });
  return steps.flatMap(step => {
    const receipt = localImageReceiptSchema.safeParse(step.output).data;
    return receipt ? [{ receipt, external: step.toolName === "readExternalProjectFile" }] : [];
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

export function selectPriorLocalImages(images: Awaited<ReturnType<typeof latestRecordedImages>>, request: string, workspace: boolean, external: boolean) {
  const paths = new Map<string, LocalImageReceipt>();
  for (const image of images) {
    const key = image.receipt.path;
    if ((image.external ? external : workspace) && !paths.has(key)) paths.set(key, image.receipt);
  }
  const named = matchNamedLocalImages([...paths.values()], request);
  if (named.length) return named.slice(0, 4);
  if (/\.(?:png|jpe?g|webp|gif|pdf|svg)\b/i.test(request)) return [];
  if (/\b(?:that|this|previous|earlier|last)\s+(?:image|picture|screenshot|photo)\b|(?:这|那|上一|刚才|前面).{0,6}(?:图|截图|照片)/i.test(request)) {
    return [...paths.values()].slice(0, 1);
  }
  return [];
}
