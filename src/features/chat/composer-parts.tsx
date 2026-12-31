"use client";
import { canSteerQueued } from "./conversation-session";
import { CornerUpRight, FileText, ListOrdered, PencilLine, X } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { t, tf } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { Button } from "@/components/ui/button";
import { isDocumentAttachment } from "@/lib/media/limits";
import { attachmentLabel } from "@/features/chat/draft";
import type { ChatState } from "@/features/chat/use-chat-state";
import { useState } from "react";
import { ImageViewer } from "@/components/media/image-viewer";
import { viewedImage } from "./answer-picture";

/** Written while the answer was still coming: sent in order once the conversation is free. */
export function QueuedMessages({
  queuedMessages, queueHeldBy, confirmQueued, editQueued, removeQueued, steering, sendingQueuedId, sendingUpdate, steerQueued,
}: Pick<ChatState, "queuedMessages" | "queueHeldBy" | "confirmQueued" | "editQueued" | "removeQueued" | "steering" | "sendingQueuedId" | "sendingUpdate" | "steerQueued">) {
  useLocale();
  if (!queuedMessages.length) return null;
  return (
    <ol className="composer-queue" aria-label={t("chat.queue.label")}>
      {queuedMessages.map((item, index) => {
        const pending = sendingQueuedId === item.id;
        const target = steering && canSteerQueued(steering, item) ? steering.target : undefined;
        const label = item.text || item.attachments.map(file => file.filename ?? "").join(t("chat.composer.attachmentSeparator"));
        return <li key={item.id}>
          <div className="composer-queue-item">
            <span title={t("chat.queue.hint")} className="inline-flex items-center gap-1 text-muted-foreground">
              <ListOrdered aria-hidden="true" className="size-3.5" />{t("chat.queue.short")}
            </span>
            <span className="composer-queue-text truncate" title={label}>{label}</span>
            {index === 0 && queueHeldBy?.confirmable &&
              <Button type="button" variant="outline" size="sm" className="h-6 px-2" disabled={!confirmQueued} onClick={confirmQueued}>{t("chat.queue.sendFirst")}</Button>}
            {target || pending ? (
              <Button variant="ghost" size="sm" className="h-7 gap-1 px-2" disabled={sendingUpdate}
                aria-label={t("chat.steer.queued")} title={t("chat.steer.hint")} onClick={() => target && void steerQueued(target, item)}>
                {pending ? <Spinner /> : <CornerUpRight aria-hidden="true" />}{t("chat.steer.short")}
              </Button>
            ) : null}
            <Button variant="ghost" size="icon-sm" className="composer-queue-action" disabled={pending}
              aria-label={t("chat.queue.edit")} title={t("chat.queue.edit")} onClick={() => editQueued(item.id)}>
              <PencilLine aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon-sm" className="composer-queue-action" disabled={pending}
              aria-label={t("chat.queue.remove")} title={t("chat.queue.remove")} onClick={() => removeQueued(item.id)}>
              <X aria-hidden="true" />
            </Button>
          </div>
          {item.steeringId && !pending ? <p className="composer-queue-hint composer-queue-held" role="status">{t("chat.queue.unconfirmed")}</p> : null}
        </li>;
      })}
      {queueHeldBy && queueHeldBy.key !== "chat.queue.unconfirmed"
        ? <li className="composer-queue-hint composer-queue-held" role="status">
          {tf(queueHeldBy.key, queueHeldBy.values ?? {})}
          {queueHeldBy.review && <> {t("chat.queue.reviewAfterModeChange")}</>}
        </li> : null}
    </ol>
  );
}

/*
 * What is attached, and an upload still under way. A thumbnail is worth more
 * than a file name here: the user is deciding whether the right picture got
 * attached, and a name cannot answer that. Each one removes itself rather than
 * only offering "remove all", because fixing a wrong pick should not cost the
 * picks that were right.
 */
export function ComposerAttachments({ attachments, imageOptions, maskIndex, removeAttachmentAt, isUploadingAttachments }: Pick<ChatState, "attachments" | "imageOptions" | "maskIndex" | "removeAttachmentAt" | "isUploadingAttachments">) {
  useLocale();
  const [preview, setPreview] = useState<{ attachment: typeof attachments[number]; button: HTMLButtonElement } | null>(null);
  const viewing = preview && attachments.includes(preview.attachment) ? preview : null;
  if (!attachments.length && !isUploadingAttachments) return null;
  /*
   * One row of tiles the same height, an image as its thumbnail and a document as
   * its name and type. Each has its own remove in its corner, shown when it is
   * pointed at or reached by keyboard (always on a touch screen), so the row holds
   * nothing else; sending takes them all.
   */
  return (
    <><ul className="composer-attachments" aria-label={t("chat.composer.attachmentListLabel")}>
      {attachments.map((attachment, index) => {
        const name = attachmentLabel(attachment);
        const document = isDocumentAttachment(attachment.mediaType);
        return <li className="composer-attachment group" key={`${attachment.url}-${index}`}>
          {document ? (
            <div className="composer-file" title={name}>
              <FileText aria-hidden="true" className="composer-file-icon" />
              <span className="composer-file-text">
                <span className="composer-file-name">{name}</span>
                <span className="composer-file-type">{attachment.mediaType === "application/pdf" ? "PDF" : "Word"}</span>
              </span>
            </div>
          ) : (
            <button type="button" className="composer-thumbnail-preview" aria-label={`${t("asset.openViewer")} · ${name}`}
              aria-haspopup="dialog" title={name} onClick={event => setPreview({ attachment, button: event.currentTarget })}>
              {/* eslint-disable-next-line @next/next/no-img-element -- the asset uses the local credential. */}
              <img alt={name} className="composer-thumbnail" src={attachment.url} draggable={false} />
            </button>
          )}
          {(imageOptions || index === maskIndex) && !document && <span className="mt-1 block text-center text-[10px] text-muted-foreground">
            {index + 1} · {t(index === maskIndex ? "chat.imageOptions.mask" : index === 0 ? "chat.imageOptions.source" : "chat.imageOptions.reference")}
          </span>}
          <button aria-label={document ? tf("ui.chat.document-attachment.removeAttachment", { v0: name }) : t("chat.composer.removeAttachment")} className="composer-attachment-remove" onClick={() => removeAttachmentAt(index)} type="button">
            <X aria-hidden="true" />
          </button>
        </li>;
      })}
      {/* An upload under way holds its place in the row rather than adding a line under it. */}
      {isUploadingAttachments ? <li className="composer-attachment">
        <p className="composer-file composer-file-pending" role="status"><Spinner aria-hidden="true" className="size-3.5" /><span className="composer-file-name">{t("chat.composer.uploadingAttachment")}</span></p>
      </li> : null}
    </ul>
      <ImageViewer image={viewing ? viewedImage(viewing.attachment.url, attachmentLabel(viewing.attachment)) : null}
        returnFocus={() => preview?.button.isConnected ? preview.button : null} onClose={() => setPreview(null)} />
    </>
  );
}
