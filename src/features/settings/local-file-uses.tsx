"use client";
import { useLocale } from "@/lib/locale/client";

import { useState } from "react";
import { FolderOpen } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { chatModelLabel } from "@/lib/ai/ui-message";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { t, tf, localizeMessage } from "@/lib/locale";
import { cn } from "@/lib/utils/cn";

export type LocalFileUse = {
  /** The granted folder, as the assistant named it. */
  grantLabel: string;
  grantId: string;
  /** The name inside that folder, which is what the model worked with. */
  path: string;
  toolId: string;
};

// A local tool can finish before the next request fails or switches providers.
// The final answer identifies its model but cannot establish every file recipient.
export function LocalFileUses({ uses, answeredBy, compact = false }: { uses: LocalFileUse[]; answeredBy?: ModelRef; compact?: boolean }) {
  useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (uses.length === 0) return null;

  /**
   * Ask the service to turn the name into a real path, then hand that to the
   * shell. The service re-checks containment, so this cannot be used to point a
   * file manager at something outside a grant.
   */
  async function reveal(use: LocalFileUse) {
    setBusy(use.path);
    setError(null);
    try {
      const response = await fetch("/api/directory-grants/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grantId: use.grantId, path: use.path })
      });
      if (!response.ok) throw new Error(t("localFiles.revealFailed"));
      const payload = await response.json();
      const bridge = window.riaDesktop;
      // Outside the desktop shell there is no file manager to point at, so the
      // button is not offered rather than quietly doing nothing.
      if (!bridge?.revealPath) return;
      await bridge.revealPath(payload.data.absolutePath);
    } catch (revealError) {
      setError(revealError instanceof Error ? revealError.message : t("localFiles.revealFailed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={cn("text-xs", compact ? "py-2 pl-5" : "mt-2 rounded-lg border border-border bg-muted/40 px-3 py-2")}>
      {!compact ? <p className="font-medium text-foreground">{t("localFiles.usedTitle")}</p> : null}
      <ul className="mt-1 space-y-1 text-muted-foreground">
        {uses.map((use) => (
          <li className="flex items-center justify-between gap-2" key={`${use.toolId}:${use.path}`}>
            <span className="min-w-0 truncate" title={`${use.grantLabel}/${use.path}`}>
              {use.grantLabel}/{use.path}
            </span>
            {typeof window !== "undefined" && window.riaDesktop?.revealPath ? (
              <Button disabled={busy === use.path} onClick={() => void reveal(use)} size="sm" type="button" variant="ghost">
                {busy === use.path
                  ? <Spinner aria-hidden="true" className="h-3 w-3" />
                  : <FolderOpen aria-hidden="true" className="h-3 w-3" />}
                {t("localFiles.reveal")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {answeredBy ? <p className="mt-1 wrap-anywhere text-muted-foreground">{tf("localFiles.answeredBy", { model: chatModelLabel(answeredBy) })}</p> : null}
      {error ? <p className="mt-1 text-destructive">{localizeMessage(error)}</p> : null}
    </div>
  );
}
