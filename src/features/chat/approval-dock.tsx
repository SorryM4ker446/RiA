"use client";
import { z } from "zod";
import { Reveal } from "@/components/ui/reveal";
import { useLocale } from "@/lib/locale/client";

import { toolText } from "@/tools/display";
import { t, tf, localizeMessage } from "@/lib/locale";

import { useId, useRef, useState } from "react";
import { ArrowLeftRight, Check, ChevronDown, X } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils/cn";
import { ASSET_ID_PATTERN, mediaUrl } from "@/lib/media/message-codec";
import { isToolPart, safeJson, type ToolPart } from "./page-utils";
import type { ChatState } from "./use-chat-state";
import { CommandText } from "./command-text";
import { terminalLimitLabel } from "./terminal-result";
import { DiffText } from "./diff-text";
import { QuestionCard, pendingQuestion } from "./question-card";
import { recordedLocalImageId } from "@/lib/project-files/image-receipt";
import type { externalDiscoveryInput } from "@/lib/project-files/inputs/external";
import { LocalImagePreview } from "./local-image-source";

const organizedEntries = z.object({ entries: z.array(z.object({
  operation: z.enum(["mkdir", "copy", "rename", "move", "delete"]), directory: z.boolean(),
  path: z.string(), destination: z.string().optional(), replaces: z.object({ bytes: z.number() }).optional(),
})).min(1) });

type Props = Pick<ChatState, "activeChatId" | "messages" | "isPending" | "addToolApprovalResponse" | "selectedModelInfo" | "declineApprovals" | "setIsModelMenuOpen"> & { onDetails: (messageId: string) => void };

export function ApprovalDock({ activeChatId, messages, isPending, addToolApprovalResponse, selectedModelInfo, declineApprovals, setIsModelMenuOpen, onDetails }: Props) {
  useLocale();
  const message = messages.at(-1);
  const tools = message?.role === "assistant" ? message.parts.filter(isToolPart) : [];
  const pending = tools.filter(part => part.state === "approval-requested" && "approval" in part && !!part.approval);
  // A question asks for an answer, not a yes or no.
  const question = message?.role === "assistant" ? pendingQuestion(messages) : null;
  // Answered or approved, the card folds away instead of vanishing.
  return <Reveal>{!message || message.role !== "assistant" ? null
    : question ? <QuestionCard key={`${message.id}:${question.part.toolCallId}`} {...question} count={pending.length} disabled={isPending} respond={addToolApprovalResponse} />
    : pending.length ? <ApprovalRequest key={`${message.id}:${pending[0].toolCallId}`} chatId={activeChatId} part={pending[0]} count={pending.length} disabled={isPending} modelCannotContinue={selectedModelInfo?.supportsTools === false} respond={addToolApprovalResponse} decline={async () => { await declineApprovals(message.id); }} changeModel={() => setIsModelMenuOpen(true)} onDetails={() => onDetails(message.id)} />
    : null}</Reveal>;
}

function ApprovalRequest({ chatId, part, count, disabled: busyElsewhere, modelCannotContinue, respond, decline, changeModel, onDetails }: {
  chatId: string | null;
  part: ToolPart; count: number; disabled: boolean; modelCannotContinue: boolean;
  respond: ChatState["addToolApprovalResponse"]; decline: () => Promise<void>; changeModel: () => void; onDetails: () => void;
}) {
  useLocale();
  // Either answer continues the turn, which a model that cannot call tools cannot do. It can
  // still be given up without the model, or the model changed so the request can be answered.
  const disabled = busyElsewhere;
  const toolId = part.type.replace(/^tool-/, "");
  const terminal = part.type === "tool-runTerminalCommand";
  const search = part.type === "tool-findExternalProjectFiles" ? part.input as z.infer<typeof externalDiscoveryInput> : null;
  const externalRead = part.type === "tool-readExternalProjectFile";
  const externalEdit = part.type === "tool-editExternalProjectFile";
  const batchEdit = part.type === "tool-editProjectFiles";
  const externalOrganize = part.type === "tool-organizeExternalProjectFile";
  const createFile = externalOrganize && (part.input as { operation?: unknown } | undefined)?.operation === "create";
  const organize = part.type === "tool-organizeProjectFile";
  const entry = part.type === "tool-saveKnowledgeEntry" ? part.input as { key?: unknown; value?: unknown; binding?: { replaces?: { value?: unknown } | null; stale?: unknown } } | undefined : undefined;
  // The server found the entry this would replace; its text is what the user is agreeing to lose.
  const replaced = typeof entry?.binding?.replaces?.value === "string" ? entry.binding.replaces.value : null;
  // A picture to be made is approved by its description, which the model wrote.
  const picture = part.type === "tool-generateImage" ? part.input as { prompt?: unknown; referenceImages?: unknown; localImageReferences?: unknown; aspectRatio?: unknown } | undefined : undefined;
  const pictureReferences = Array.isArray(picture?.referenceImages) ? picture.referenceImages.filter((id): id is string => typeof id === "string" && ASSET_ID_PATTERN.test(id)) : [];
  const localReferences = recordedLocalImageId.array().safeParse(picture?.localImageReferences).data ?? [];
  const referenceCount = pictureReferences.length + localReferences.length;
  // A terminal command, an entry's text being replaced, or a picture's description is what is being approved, so it is shown from the start.
  const [detailsState, setDetailsState] = useState<"unopened" | "open" | "closed">(terminal || createFile || externalEdit || batchEdit || replaced !== null || picture ? "open" : "unopened");
  const expanded = detailsState === "open";
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const detailsId = useId();
  const busy = useRef(false);
  const approval = "approval" in part ? part.approval : undefined;
  const input = part.input as { command?: unknown; path?: unknown; startLine?: number; lineCount?: number; startColumn?: number; operation?: string; reason?: unknown; timeoutSeconds?: unknown; interactive?: unknown; runInBackground?: unknown; autoReview?: { reason?: unknown }; binding?: { workspaceId?: string | null; bytes?: number; absolutePath?: unknown; cwd?: unknown; shell?: { label?: unknown }; path?: unknown; destination?: unknown; diff?: unknown; added?: unknown; removed?: unknown; stale?: unknown; contentKind?: unknown }; arguments?: unknown } | undefined;
  const externalPath = input?.binding?.absolutePath ?? input?.path;
  const contentKind = externalRead ? input?.binding?.contentKind : undefined;
  const standalone = input?.binding?.workspaceId === null;
  const externalTitle = externalRead ? t(contentKind || standalone ? "tools.readExternalProjectFile.displayName" : "ui.chat.externalFile.read")
    : externalEdit ? t(standalone ? "tools.editExternalProjectFile.displayName" : "ui.chat.externalFile.edit") : undefined;
  const readNotice = contentKind === "png" || contentKind === "jpeg" || contentKind === "webp" || contentKind === "gif" ? t("ui.chat.externalFile.sendImage")
    : contentKind === "pdf" || contentKind === "docx" ? t("ui.chat.externalFile.sendDocument")
    : !externalRead || !input?.startLine || !input.lineCount ? null
    : input.startColumn ? tf("ui.chat.externalFile.sendColumn", { line: input.startLine, column: input.startColumn })
    : tf("ui.chat.externalFile.sendText", { line: input.startLine, count: input.lineCount });
  // An edit is approved by the diff the server computed from the file, never by its raw arguments.
  const edit = (externalEdit || createFile || batchEdit || part.type === "tool-editProjectFile") && typeof input?.binding?.diff === "string" ? input.binding as { cwd?: unknown; path?: unknown; diff: string; added?: unknown; removed?: unknown; stale?: unknown } : null;
  const organized = organize ? organizedEntries.safeParse(input?.binding).data : undefined;
  const fileAction = input?.operation as "create" | "mkdir" | "copy" | "rename" | "move" | "delete" | undefined;
  const entryText = typeof entry?.value === "string" ? entry.value : "";
  const command = detailsState === "unopened" ? "" : terminal && typeof input?.command === "string" ? input.command : edit ? edit.diff
    : picture ? String(picture.prompt ?? "")
    : entry ? replaced !== null ? [...replaced.split("\n").map(line => `- ${line}`), ...entryText.split("\n").map(line => `+ ${line}`)].join("\n") : entryText
      : safeJson(input?.arguments ?? part.input);
  async function decide(approved: boolean) {
    if (!approval || disabled || busy.current || (approved && modelCannotContinue)) return;
    busy.current = true;
    setSubmitting(true);
    setError(null);
    try {
      if (modelCannotContinue) await decline();
      else await respond({ id: approval.id, approved, ...(!approved ? { reason: t("chat.messages.approvalRejectedReason") } : {}) });
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("ui.chat.approval-dock.approvalFailedPleaseTryAgain")); }
    finally { busy.current = false; setSubmitting(false); }
  }
  return <Card id="chat-approval-card" role="region" aria-label={t("ui.chat.approval-dock.actionApproval")} tabIndex={-1} className="approval-card mx-auto w-full max-w-[42rem] shrink-0">
    <CardHeader className={cn("gap-2 px-3 py-2", externalOrganize || organize ? "flex-col items-stretch sm:flex-row sm:items-center" : "flex-row items-center")}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2"><Badge variant="warning">{t("ui.chat.approval-dock.pendingApproval")}</Badge><CardTitle className="min-w-0 truncate text-sm">{externalTitle ?? toolText(toolId, "displayName", part.title ?? toolId)}</CardTitle></div>
        <CardDescription role="status" className="sr-only">{t("chat.messages.approvalPending")}</CardDescription>
        {search ? <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-xs">
            <dt>{t("ui.chat.externalFile.searchName")}</dt>
            <dd className="select-text break-all font-mono"><bdi>{search.name}</bdi></dd>
            <dt>{t("ui.chat.externalFile.searchFolder")}</dt>
            <dd className="select-text break-all font-mono"><bdi>{search.location ? t(`ui.chat.externalFile.${search.location}`) : search.directory}</bdi></dd>
          </dl>
          <p className="text-xs text-muted-foreground">{t("ui.chat.externalFile.search")}</p>
        </> : null}
        {externalTitle && typeof externalPath === "string" ? <p className="select-text break-all font-mono text-xs">{externalPath}</p> : null}
        {(externalTitle || externalOrganize) && typeof input?.reason === "string" ? <p className="break-words text-xs text-muted-foreground">{input.reason}</p> : null}
        {externalOrganize && fileAction && typeof externalPath === "string" ? <>
          <p className={cn("text-xs font-medium", fileAction === "delete" && "text-destructive")}>
            {t(`chat.projectChanges.${fileAction}`)} · {input?.binding?.bytes} B
          </p>
          <dl tabIndex={0} className="chat-list-scroll grid max-h-32 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 overflow-y-auto rounded-md bg-muted/50 p-2 text-xs">
            <dt className="text-muted-foreground">{t(createFile ? "chat.projectChanges.destination" : "chat.projectChanges.source")}</dt>
            <dd className="select-text break-all font-mono" dir="ltr">{externalPath}</dd>
            {typeof input?.binding?.destination === "string" ? <>
              <dt className="text-muted-foreground">{t("chat.projectChanges.destination")}</dt>
              <dd className="select-text break-all font-mono" dir="ltr">{input.binding.destination}</dd>
            </> : null}
          </dl>
          {fileAction === "move" || fileAction === "rename" ? <p className="text-xs text-muted-foreground">{t("chat.projectChanges.removeAfterCopy")}</p> : null}
          {fileAction === "delete" ? <p className="text-xs text-muted-foreground">{t("chat.projectChanges.keepCopy")}</p> : null}
          {createFile && input?.binding?.bytes === 0 ? <p className="text-xs">{t("chat.projectChanges.emptyFile")}</p> : null}
        </> : null}
        {readNotice ? <p className="break-words text-xs text-muted-foreground">{readNotice}</p> : null}
        {terminal ? <p className="break-all text-xs text-muted-foreground" title={typeof input?.binding?.cwd === "string" ? input.binding.cwd : undefined}>{typeof input?.binding?.shell?.label === "string" ? input.binding.shell.label + " · " : ""}{t("ui.chat.approval-dock.workingDirectory")}{typeof input?.binding?.cwd === "string" ? input.binding.cwd : t("ui.chat.approval-dock.waitingForDirectoryValidation")}{input?.interactive === true ? ` · ${t("ui.chat.terminal-result.interactive")}` : input?.runInBackground === true ? ` · ${t("ui.chat.terminal-result.background")}` : ""}{terminalLimitLabel(input?.timeoutSeconds) ? ` · ${terminalLimitLabel(input?.timeoutSeconds)}` : ""}</p> : null}
        {input?.autoReview ? <p className="text-xs text-muted-foreground">{typeof input.autoReview.reason === "string" && input.autoReview.reason.trim()
          ? tf("ui.chat.approval-dock.autoReviewAsked", { reason: input.autoReview.reason.trim() }) : t("ui.chat.approval-dock.autoReviewFailed")}</p> : null}
        {edit && !externalEdit && typeof edit.cwd === "string" ? <p className="truncate text-xs text-muted-foreground" title={edit.cwd}>{t("ui.chat.approval-dock.workingDirectory")}{edit.cwd}</p> : null}
        {edit && !batchEdit && !createFile ? <p className="truncate text-xs text-muted-foreground" title={typeof edit.path === "string" ? edit.path : undefined}>{externalEdit ? null : `${t("ui.chat.approval-dock.file")}${String(edit.path ?? "")} `}{tf("ui.chat.approval-dock.changeCounts", { added: Number(edit.added ?? 0), removed: Number(edit.removed ?? 0) })}</p> : null}
        {organized && (organized.entries.length > 1 || organized.entries[0].directory || organized.entries[0].replaces) ? <>
          <ul tabIndex={0} className="chat-list-scroll max-h-36 space-y-1 overflow-y-auto rounded-md bg-muted/50 p-2 text-xs">
            {organized.entries.map(item => <li key={item.path} className="select-text break-all">
              <span className={cn("font-medium", (item.replaces || item.operation === "delete") && "text-destructive")}>
                {item.directory && item.operation !== "mkdir" ? t(`chat.projectChanges.folder.${item.operation}`) : t(`chat.projectChanges.${item.operation}`)}{item.replaces ? ` · ${t("chat.projectChanges.overwrite")} (${item.replaces.bytes} B)` : ""}
              </span>
              {" · "}<bdi className="font-mono">{item.path}{item.directory ? "/" : ""}</bdi>
              {item.destination ? <> → <bdi className="font-mono">{item.destination}{item.directory ? "/" : ""}</bdi></> : null}
            </li>)}
          </ul>
          {organized.entries.some(item => item.directory) ? <p className="text-xs text-muted-foreground">{t("chat.projectChanges.directoryUndo")}</p> : null}
        </> : organize && fileAction && ["mkdir", "copy", "rename", "move", "delete"].includes(fileAction) ? <p className="break-all text-xs">
          {t(`chat.projectChanges.${fileAction}`)} · {String(input?.binding?.path ?? "")}{typeof input?.binding?.destination === "string" ? ` → ${input.binding.destination}` : ""}
        </p> : null}
        {organize && typeof input?.binding?.cwd === "string" ? <p className="truncate text-xs text-muted-foreground" title={input.binding.cwd}>{input.binding.cwd}</p> : null}
        {edit?.stale ? <p role="alert" className="text-xs text-destructive">{t("ui.chat.approval-dock.staleEdit")}</p> : null}
        {entry ? <p className="truncate text-xs text-muted-foreground" title={String(entry.key ?? "")}>{t(replaced !== null ? "ui.chat.approval-dock.replacesEntry" : "ui.chat.approval-dock.newEntry")}{String(entry.key ?? "")}</p> : null}
        {entry?.binding?.stale ? <p role="alert" className="text-xs text-destructive">{t("ui.chat.approval-dock.staleEntry")}</p> : null}
        {picture ? <p className="text-xs text-muted-foreground">{[
          referenceCount ? tf("ui.chat.approval-dock.pictureReferences", { count: referenceCount }) : "",
          typeof picture.aspectRatio === "string" ? picture.aspectRatio : "",
          t("ui.chat.approval-dock.pictureCost"),
        ].filter(Boolean).join(" · ")}</p> : null}
      </div>
      {modelCannotContinue ? <div className="flex shrink-0 items-center gap-1">
        <Button size="sm" disabled={submitting} onClick={changeModel}><ArrowLeftRight data-icon="inline-start" />{t("chat.approval.changeModel")}</Button>
        <Button size="sm" variant="outline" disabled={disabled || submitting} onClick={event => { if (event.detail <= 1) void decide(false); }}>{submitting ? <Spinner data-icon="inline-start" /> : <X data-icon="inline-start" />}{t("chat.approval.decline")}</Button>
      </div> : <div className="flex shrink-0 items-center gap-1">
        <Button size="sm" disabled={disabled || submitting} onClick={event => { if (event.detail <= 1) void decide(true); }}>{submitting ? <Spinner data-icon="inline-start" /> : <Check data-icon="inline-start" />}{t("chat.messages.approve")}</Button>
        <Button size="sm" variant="outline" disabled={disabled || submitting} onClick={event => { if (event.detail <= 1) void decide(false); }}><X data-icon="inline-start" />{t("chat.messages.reject")}</Button>
      </div>}
    </CardHeader>
    <div id={detailsId} className="approval-details" data-state={expanded ? "open" : "closed"} aria-hidden={!expanded} inert={!expanded}>
      <div className="min-h-0 overflow-hidden">
        <CardContent className="px-3 pb-1 pt-0">
          {detailsState !== "unopened" && referenceCount ? <div className="mb-2 flex flex-wrap gap-1.5">
            {pictureReferences.map((id, index) => (
              // eslint-disable-next-line @next/next/no-img-element -- Only a browser carrying the local session can load a private reference.
              <img key={id} src={mediaUrl(id)} alt={tf("ui.chat.approval-dock.pictureReference", { index: index + 1 })} className="size-12 rounded border bg-muted object-contain" />
            ))}
            {chatId ? localReferences.map((id, index) => <LocalImagePreview key={id} chatId={chatId} id={id} approval
              label={tf("ui.chat.approval-dock.pictureReference", { index: pictureReferences.length + index + 1 })} />) : null}
          </div> : null}
          {detailsState !== "unopened" ? <pre aria-label={terminal ? t("ui.chat.approval-dock.powerShellCommand") : edit ? t("ui.chat.approval-dock.changesAwaitingApproval") : entry ? t("ui.chat.approval-dock.entryAwaitingApproval") : picture ? t("ui.chat.approval-dock.pictureAwaitingApproval") : t("ui.chat.approval-dock.parametersAwaitingApproval")} className="execution-code chat-list-scroll" tabIndex={expanded ? 0 : -1}>{terminal ? <CommandText command={command} /> : edit || replaced !== null ? <DiffText diff={command} /> : command}</pre> : null}
        </CardContent>
      </div>
    </div>
    {modelCannotContinue ? <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">{t("chat.approval.modelCannotContinue")}</p> : null}
    {error ? <p role="alert" className="px-3 pb-1 text-xs text-destructive">{localizeMessage(error)}</p> : null}
    <CardFooter className="flex-wrap gap-1 px-2 pb-1 pt-0">
      {externalRead || organize || (externalOrganize && !createFile) ? null : <Button size="sm" variant="ghost" aria-controls={detailsId} aria-expanded={expanded} onClick={() => setDetailsState(value => value === "open" ? "closed" : "open")}><ChevronDown data-icon="inline-start" className={cn("transition-transform duration-[--dur-fast] motion-reduce:transition-none", expanded && "rotate-180")} />{expanded ? t("ui.chat.approval-dock.collapseDetails") : t("media.viewDetails")}</Button>}
      {count > 1 ? <span className="text-xs text-muted-foreground">{tf("ui.chat.approval-dock.more", { count: count - 1 })}</span> : null}
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onDetails}>{t("ui.chat.approval-dock.executionDetails")}</Button>
    </CardFooter>
  </Card>;
}
