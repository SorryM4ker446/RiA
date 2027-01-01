"use client";
import { useLocale } from "@/lib/locale/client";
import { t, tf, type MessageKey } from "@/lib/locale";
import { CircleAlert, Cpu, MessageCircleQuestionMark, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/ui/reveal";
import { useOpenSettings } from "@/features/settings/settings-context";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";
import type { ModelHint } from "./preferences";
import { cn } from "@/lib/utils/cn";

/** A send stopped in the composer before anything was requested. */
export type InputNotice = { key: MessageKey; values?: Record<string, string> };

/**
 * What stands between the user and sending, said once, above the composer.
 * The model comes first, including a saved destination that is no longer
 * available. Otherwise, explain why the last send stayed in the composer.
 * Both are guidance rather than errors, because nothing was requested, and they
 * fold away once the cause is dealt with.
 *
 * While the model menu is open the text fades but keeps its place, so the menu
 * does not sit on top of it and closing the menu does not move the composer.
 */
export function ComposerNotice({ modelHint, notice, imageQuestion = false, dimmed, onChooseModel, onDismiss, onSwitchToChat }: {
  modelHint: ModelHint | null;
  notice: InputNotice | null;
  /** The image mode holds text that reads as a question, which it would draw rather than answer. */
  imageQuestion?: boolean;
  dimmed: boolean;
  onChooseModel: () => void;
  onDismiss: () => void;
  onSwitchToChat?: () => void;
}) {
  useLocale();
  const openSettings = useOpenSettings();
  const changeKey = useDesktopRuntime() && (modelHint?.rejected === "key" || modelHint?.rejected === "unconfigured");
  const content = modelHint ? <>
    <span className="flex min-w-0 items-center gap-2 text-muted-foreground"><Cpu aria-hidden="true" className="size-4 shrink-0" /><span className="min-w-0 [overflow-wrap:anywhere]">{modelHint.text}</span></span>
    {modelHint.rejected && <Button size="sm" variant="ghost" className="shrink-0"
      onClick={() => changeKey ? openSettings("services", "service-keys") : openSettings("models", "model-library")}>
      {t(!changeKey ? "models.access.manage" : modelHint.rejected === "unconfigured" ? "models.access.configure" : "models.access.updateKey")}
    </Button>}
    {modelHint.action ? <Button size="sm" variant="ghost" className="shrink-0" onClick={() => modelHint.action === "add" ? openSettings("models") : onChooseModel()}>
      {t(modelHint.action === "add" ? "chat.modelHint.addAction" : "chat.modelHint.chooseAction")}
    </Button> : null}
  </> : notice ? <>
    <span className="flex min-w-0 items-center gap-2 text-muted-foreground"><CircleAlert aria-hidden="true" className="size-4 shrink-0" />{notice.values ? tf(notice.key, notice.values) : t(notice.key)}</span>
    <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={t("chatPage.dismissError")} onClick={onDismiss}><X aria-hidden="true" className="size-4" /></Button>
  </> : imageQuestion ? <>
    <span className="flex min-w-0 items-center gap-2 text-muted-foreground" data-testid="image-question-hint"><MessageCircleQuestionMark aria-hidden="true" className="size-4 shrink-0" />{t("chat.modeHint.imageQuestion")}</span>
    {onSwitchToChat ? <Button size="sm" variant="ghost" className="shrink-0" onClick={onSwitchToChat}>{t("chat.modeHint.switchToChat")}</Button> : null}
  </> : null;
  return <Reveal className="chat-dock-notice">
    {content ? <div role="status" className={cn("mx-auto flex w-full max-w-[42rem] items-center justify-between gap-3 rounded-xl border border-border/70 px-3 py-2 text-sm transition-opacity duration-[--dur-fast]", modelHint?.rejected && "flex-wrap gap-1", dimmed && "opacity-0")}>
      {content}
    </div> : null}
  </Reveal>;
}
