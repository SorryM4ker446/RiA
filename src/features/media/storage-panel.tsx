"use client";
import { useLocale } from "@/lib/locale/client";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";

import { getApiErrorMessage } from "@/lib/api-error-message";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatSize } from "@/features/settings/data-location";
import { Reveal } from "@/components/ui/reveal";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { t, localizeMessage } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";

type StorageStats = { assetCount: number; totalBytes: number; referencedCount: number; unreferencedCount: number; reclaimableCount: number; looseFileCount: number; graceHours: number };

export function StoragePanel({ revision = 0, onChanged, embedded = false }: { revision?: number; onChanged?: () => void; embedded?: boolean }) {
  useLocale();
  const confirm = useConfirm();
  const toast = useToast();
  const [stats, setStats] = useState<StorageStats | null>(null);
  const read = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(true);
  const [cleaning, setCleaning] = useState(false);
  const busy = reading || cleaning;
  const [readError, setReadError] = useState("");
  const [cleanupError, setCleanupError] = useState("");
  const error = cleanupError || readError;
  const refresh = useCallback(async () => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setReading(true); setReadError("");
    try {
      const response = await fetch("/api/media", { cache: "no-store", signal: controller.signal });
      const payload = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(getApiErrorMessage(payload, t("mediaStorage.loadError")));
      setStats(payload.data);
    } catch (error) { if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : t("mediaStorage.readFailed")); }
    finally { if (read.current === controller) { read.current = null; setReading(false); } }
  }, []);
  useEffect(() => {
    if (!cleaning) void refresh();
    return () => { read.current?.abort(); read.current = null; };
  }, [refresh, revision, cleaning]);

  async function cleanup() {
    setCleaning(true); setCleanupError(""); setReadError("");
    try {
      const response = await workspaceFetch("/api/media/cleanup", { method: "POST" });
      const payload = await response.json();
      if (!response.ok) throw new Error(getApiErrorMessage(payload, t("mediaStorage.cleanupFailed")));
      toast(`${t("mediaStorage.cleaned")} ${payload.data.removedCount} ${t("mediaStorage.freedFiles")} ${formatSize(payload.data.freedBytes)}${payload.data.failedCount ? ` ${payload.data.failedCount} ${t("mediaStorage.failedSuffix")}` : ""}`);
    } catch (error) { setCleanupError(error instanceof Error ? error.message : t("mediaStorage.cleanupFailed")); }
    // A lost response can follow a committed deletion. Re-read without resending the cleanup.
    finally { setCleaning(false); onChanged?.(); }
  }
  async function askCleanup() {
    if (await confirm({ title: t("mediaStorage.cleanup"), description: t("mediaStorage.retentionNote"), action: t("mediaStorage.confirmCleanup"), destructive: true })) await cleanup();
  }

  const content = <div className="flex flex-col gap-4">
    <Reveal className="-mt-4">{error ? <p role="alert" className="mt-4 rounded-lg bg-destructive/5 p-3 text-sm text-destructive shadow-hairline"><span>{localizeMessage(error)}</span><Button size="sm" variant="ghost" className="ml-2 h-auto px-2 py-0.5 align-baseline" disabled={busy} onClick={() => { setCleanupError(""); void refresh(); }}>{t("ui.chat.chat-toolbar.retry")}</Button></p> : null}</Reveal>
    {stats ? <dl className="stat-grid">
      <div><dt>{t("mediaStorage.diskUsage")}</dt><dd>{formatSize(stats.totalBytes).split(" ")[0]} <span className="text-xs font-normal text-muted-foreground">{formatSize(stats.totalBytes).split(" ")[1]}</span></dd></div>
      <div><dt>{t("mediaStorage.assetCount")}</dt><dd>{stats.assetCount}</dd></div>
      <div><dt>{t("mediaStorage.referenced")}</dt><dd>{stats.referencedCount}</dd></div>
      <div><dt>{t("mediaStorage.unreferenced")}</dt><dd>{stats.unreferencedCount}</dd></div>
      <div><dt>{t("mediaStorage.reclaimable")}</dt><dd>{stats.reclaimableCount}</dd></div>
    </dl> : <p className="text-sm text-muted-foreground">{busy ? t("mediaStorage.loading") : t("mediaStorage.empty")}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="max-w-2xl text-xs leading-5 text-muted-foreground">{t("mediaStorage.retentionNote")}</p>
      <div className="flex items-center gap-1"><Button size="sm" variant="ghost" disabled={busy || !stats?.reclaimableCount} onClick={() => void askCleanup()}>{t("mediaStorage.cleanup")}</Button></div></div>
  </div>;
  // Read again when the window comes back into view, instead of a refresh button.
  useRefreshOnReturn(() => { if (!read.current) return refresh(); }, !cleaning);
  if (embedded) return content;
  return <section className="surface" aria-label={t("mediaStorage.title")}><div className="flex flex-col gap-1 p-5 pb-0"><h2 className="text-base font-semibold tracking-title">{t("mediaStorage.title")}</h2><p className="text-sm text-muted-foreground">{t("mediaStorage.description")}</p></div><div className="p-5">{content}</div></section>;
}
