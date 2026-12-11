"use client";

import { useRef, useState } from "react";
import { ExternalLink, ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ImageViewer } from "@/components/media/image-viewer";
import { t } from "@/lib/locale";
import type { LocalImageReceipt } from "@/lib/project-files/image-receipt";

const localImageUrl = (chatId: string, id: string) =>
  `/api/conversations/${encodeURIComponent(chatId)}/local-images/${encodeURIComponent(id)}`;

export function LocalImagePreview({ chatId, id, label, name = label, approval }: {
  chatId: string; id: string; label: string; name?: string; approval?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  return <>
    <Button asChild size="sm" variant={approval ? "outline" : "ghost"}>
      <button ref={trigger} type="button" onClick={() => setVisible(true)}><ImageIcon data-icon="inline-start" aria-hidden="true" />{label}</button>
    </Button>
    {visible ? <ImageViewer image={{ src: localImageUrl(chatId, id), alt: name }} onClose={() => setVisible(false)} returnFocus={() => trigger.current} /> : null}
  </>;
}

export function LocalImageSource({ chatId, image }: { chatId: string; image: LocalImageReceipt }) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  const url = localImageUrl(chatId, image.imageId);
  const filename = image.path.split(/[\\/]/).at(-1) ?? image.path;
  async function openOriginal() {
    const bridge = window.riaDesktop;
    if (!bridge?.openFile || opening) return;
    setOpening(true);
    setError(false);
    try {
      const response = await fetch(`${url}?original=1`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const { data } = await response.json();
      if (!(await bridge.openFile(data.absolutePath)).opened) setError(true);
    } catch { setError(true); }
    finally { setOpening(false); }
  }
  return <div className="mt-2 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
    <span className="truncate" title={image.path}>{filename}{image.frame === "first" ? ` · ${t("chat.localImage.firstFrame")}` : ""}</span>
    <div className="flex flex-wrap items-center gap-1">
      <LocalImagePreview chatId={chatId} id={image.imageId} label={t("chat.localImage.preview")} name={filename} />
      {typeof window !== "undefined" && window.riaDesktop?.openFile ? <Button type="button" size="sm" variant="ghost" disabled={opening} onClick={() => void openOriginal()}>
        <ExternalLink data-icon="inline-start" />{t("chat.localImage.open")}
      </Button> : null}
    </div>
    {error ? <p role="alert">{t("server.localContent.referenceUnavailable")}</p> : null}
  </div>;
}
