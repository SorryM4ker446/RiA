"use client";
import { useLocale } from "@/lib/locale/client";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";

import { formatDateTime, formatRelativeTime, t, tf, localizeMessage } from "@/lib/locale";

import { PageHeader } from "@/components/layout/page-header";
import { ListHead } from "@/components/layout/page-toolbar";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Archive, Download, MoreHorizontal, Plus, RotateCcw, Trash2, Upload } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Reveal } from "@/components/ui/reveal";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils/cn";
import { animateRemoval, removalKey } from "@/lib/ui/removal";
import { settingsRequest, jsonRequest, downloadBackup, savePreferences } from "@/features/settings/api-client";
import { formatBytes } from "@/features/media/api-client";
import { modelRefKey, type ModelPreferences, type ProviderId } from "@/lib/models/preferences-schema";
import { reloadRestoredWorkspace } from "@/features/chat/workspace-restore";
import { PreviousDrafts } from "./previous-drafts";
import { useSettingsDirty } from "@/features/settings/settings-context";
import { BACKUP_MAX_BYTES } from "@/lib/backups/limits";
type Backup = { id: string; createdAt: string; bytes: number };
type Retention = Pick<ModelPreferences, "backupRetentionDays" | "backupMaxCount">;
function retention({ backupRetentionDays, backupMaxCount }: Retention) {
  return { backupRetentionDays, backupMaxCount };
}
type ModelSummary = { providerId?: ProviderId | null; modelId: string; name: string };
function formatBackupModels(models: ModelSummary[]) {
  return models.map(({ providerId, modelId, name }) => {
    const reference = providerId ? modelRefKey({ providerId, modelId }) : modelId;
    return `${name}${t("backups.divider")}${reference}`;
  }).join(t("backups.listSeparator"));
}
type Detail = Backup & { counts: { assistantTemplates?: number; results?: number; chats: number; messages: number; tasks: number; memories: number; documents: number; assets: number; usage: number }; models?: { restored: ModelSummary[]; removed: ModelSummary[] } };
/** Workspace snapshots: create, import, download, restore, and how many to keep. */
export function BackupSettings({ active = true }: { active?: boolean }) {
  useLocale();
  const toast = useToast();
  const [backups, setBackups] = useState<Backup[]>([]);
  const [busy, setBusy] = useState(true), [error, setError] = useState("");
  const [saved, setSaved] = useState<Retention | null>(null);
  // A refresh can update the cancel target, never the baseline of an edit in progress.
  const [draft, setDraft] = useState<{ base: Retention; value: Retention } | null>(null);
  const form = draft?.value ?? saved;
  function edit(field: keyof Retention, input: string) {
    if (!form) return;
    const base = draft?.base ?? form;
    const value = { ...form, [field]: Number(input) };
    setDraft(value.backupRetentionDays === base.backupRetentionDays && value.backupMaxCount === base.backupMaxCount
      ? null : { base, value });
  }
  const read = useRef(0);
  // Which request the spinner belongs to; everything else just waits while busy.
  const [pending, setPending] = useState<"create" | "refresh" | "save" | null>(null);
  const [refreshError, setRefreshError] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [selected, setSelected] = useState<Detail | null>(null), [action, setAction] = useState<"restore" | "delete">("restore"), [confirmation, setConfirmation] = useState("");
  const dialog = useRef<HTMLDialogElement>(null), lock = useRef(false), uploadController = useRef<AbortController | null>(null);
  const refresh = useCallback(async (silent = false) => {
    const request = ++read.current;
    try {
      const [list, settings] = await Promise.all([settingsRequest<{ data: Backup[] }>("/api/backups"), settingsRequest<{ data: ModelPreferences }>("/api/models")]);
      if (request !== read.current) return;
      setBackups(list.data);
      setSaved(retention(settings.data));
      setRefreshError("");
    } catch (cause) {
      if (request !== read.current) return;
      if (!silent) throw cause;
      setRefreshError(cause instanceof Error ? cause.message : t("backups.error.load"));
    }
  }, []);
  useEffect(() => { void refresh().catch(cause => setError(cause instanceof Error ? cause.message : t("backups.error.load"))).finally(() => setBusy(false)); return () => uploadController.current?.abort(); }, [refresh]);
  async function run(operation: () => Promise<void>, current = () => true) {
    if (lock.current) return; lock.current = true; setBusy(true); setError(""); setRefreshError(""); ++read.current;
    try { await operation(); } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : t("backups.error.act")); }
    finally { lock.current = false; setBusy(false); setPending(null); }
  }
  async function importFile(file: File) {
    if (file.size > BACKUP_MAX_BYTES || !file.size) throw new Error(t("backups.error.fileSize"));
    const controller = new AbortController(); uploadController.current = controller; setProgress(0);
    let id: string | undefined;
    try {
      const started = await settingsRequest<{ data: { id: string; chunkBytes: number } }>("/api/backups/import", { ...jsonRequest("POST", { bytes: file.size }), signal: controller.signal }); id = started.data.id;
      for (let offset = 0; offset < file.size; offset += started.data.chunkBytes) {
        setProgress(Math.round(offset / file.size * 100));
        await settingsRequest(`/api/backups/import/${id}?offset=${offset}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(offset, offset + started.data.chunkBytes), signal: controller.signal });
      }
      await settingsRequest(`/api/backups/import/${id}`, { method: "POST", signal: controller.signal });
      await refresh(); toast(t("backups.notice.imported"));
    } catch (cause) {
      if (id) await settingsRequest(`/api/backups/import/${id}`, { method: "DELETE" }).catch(() => {});
      throw controller.signal.aborted ? new Error(t("backups.error.importCancelled")) : cause;
    } finally { uploadController.current = null; setProgress(null); }
  }
  const preview = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    const controller = new AbortController();
    preview.current = controller.signal;
    return () => { controller.abort(); modal?.close(); };
  }, [active]);
  function openConfirmation(backup: Backup, operation: "restore" | "delete") {
    if (!active || lock.current) return;
    const signal = preview.current;
    if (!signal || signal.aborted) return;
    void run(async () => {
      const detail = operation === "delete"
        ? { ...backup, counts: { chats: 0, messages: 0, tasks: 0, memories: 0, documents: 0, assets: 0, usage: 0 } }
        : (await settingsRequest<{ data: Detail }>(`/api/backups/${backup.id}`, { signal })).data;
      if (signal.aborted) return;
      setSelected(detail);
      setAction(operation);
      setConfirmation("");
      dialog.current?.showModal();
    }, () => !signal.aborted);
  }
  function confirm() {
    if (!selected) return; const id = selected.id; dialog.current?.close();
    void run(async () => {
      if (action === "restore") {
        const result = await settingsRequest<{ data: { safetyBackupId: string; cleanupFailed: boolean } }>(`/api/backups/${id}`, jsonRequest("POST", { confirm: true }));
        reloadRestoredWorkspace(result.data.safetyBackupId, result.data.cleanupFailed);
      } else {
        await settingsRequest(`/api/backups/${id}`, { method: "DELETE" });
        setSelected(null);
        // The card folds away before the list reloads, so nothing below it jumps.
        await animateRemoval(id, refresh);
        toast(t("backups.notice.deleted"));
      }
    });
  }
  const create = () => void run(async () => { setPending("create"); await settingsRequest("/api/backups", { method: "POST" }); await refresh(); toast(t("backups.notice.created")); });
  const reload = () => void run(async () => { setPending("refresh"); await refresh(); });
  useSettingsDirty(!!draft, pending === "save");
  const saveRetention = () => void run(async () => {
    if (!draft) return;
    setPending("save");
    const { data } = await savePreferences(draft.base, draft.value);
    setSaved(retention(data));
    setDraft(null);
    toast(t("backups.notice.retentionSaved"));
  });
  // Read again when the window comes back into view, instead of a refresh button.
  useRefreshOnReturn(() => {
    if (active && !busy && !lock.current) return refresh(true);
  });
  return <>
    <PageHeader level={2} title={t("backups.title")} description={t("backups.description")} actions={<><Button size="sm" disabled={busy} onClick={create}>{pending === "create" ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" />}{t("backups.create")}</Button></>} />
    <Reveal className="-mt-7">{error || refreshError ? <p role="alert" className="mt-7 rounded-lg bg-destructive/5 p-3 text-sm text-destructive shadow-hairline"><span>{localizeMessage(error || refreshError)}</span><Button size="sm" variant="ghost" className="ml-2 h-auto px-2 py-0.5 align-baseline" onClick={() => void reload()}>{t("ui.chat.chat-toolbar.retry")}</Button></p> : null}</Reveal>
    <Reveal className="-mt-7">{progress !== null ? <div role="status" className="mt-7 flex flex-wrap items-center gap-3 text-sm text-muted-foreground"><Spinner className="size-4" aria-hidden="true" />{`${t("backups.importNoticeBefore")} ${progress}%${t("backups.importNoticeAfter")}`}<Button size="sm" variant="ghost" onClick={() => uploadController.current?.abort()}>{t("backups.cancelImport")}</Button></div> : null}</Reveal>
    <section aria-label={t("backups.listLabel")} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-col gap-1"><h2 className="text-sm font-medium">{t("backups.listLabel")}<span className="ml-2 text-muted-foreground">{backups.length}</span></h2><p className="max-w-2xl text-xs leading-5 text-muted-foreground">{t("backups.overview")}</p></div>
        {/* The file field carries the accessible name and receives the file; the label around it is what you see and click. */}
        <Button asChild size="sm" variant="ghost" className={cn("cursor-pointer focus-within:ring-2 focus-within:ring-ring", busy && "pointer-events-none opacity-45")}><label aria-disabled={busy || undefined}><Upload data-icon="inline-start" />{t("backups.importButton")}<input type="file" className="sr-only" accept=".riab,.paib" aria-label={t("backups.importLabel")} disabled={busy} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void run(() => importFile(file)); }} /></label></Button></div>
      {backups.length ? <div className="item-list" style={{ "--cols": "20px minmax(0, 1fr) 5rem 2rem", "--cols-narrow": "minmax(0, 1fr) 5rem 2rem" } as React.CSSProperties}><ListHead><span className="col-optional" /><span>{t("ui.columns.created")}</span><span className="col-end">{t("ui.columns.size")}</span><span /></ListHead>{backups.map(backup => <BackupRow key={backup.id} backup={backup} busy={busy} onDownload={() => void run(async () => { await settingsRequest(`/api/backups/${backup.id}`); downloadBackup(backup.id); })} onRestore={() => openConfirmation(backup, "restore")} onDelete={() => openConfirmation(backup, "delete")} />)}</div> : <p className="empty-state">{t("backups.empty")}</p>}
    </section>
    <PreviousDrafts />
    <section className="flex flex-col gap-2" aria-label={t("backups.retentionLabel")}>
      <div className="flex flex-col gap-1"><h2 className="text-sm font-medium">{t("backups.retentionTitle")}</h2><p className="max-w-2xl text-xs leading-5 text-muted-foreground">{t("backups.retentionDescription")}</p></div>
      <div className="setting-rows">
        <label className="setting-row"><span className="setting-row-label">{t("backups.retentionDays")}</span><Input aria-label={t("backups.retentionDays")} className="w-28" type="number" min={1} max={365} value={form?.backupRetentionDays ?? ""} onChange={event => edit("backupRetentionDays", event.target.value)} disabled={busy || !form} /></label>
        <label className="setting-row"><span className="setting-row-label">{t("backups.retentionCount")}</span><Input aria-label={t("backups.retentionCount")} className="w-28" type="number" min={2} max={20} value={form?.backupMaxCount ?? ""} onChange={event => edit("backupMaxCount", event.target.value)} disabled={busy || !form} /></label>
      </div>
      <Reveal>{draft ? <div className="flex justify-end gap-1 pt-1"><Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>{t("ui.confirm.cancel")}</Button><Button size="sm" disabled={busy} onClick={saveRetention}>{t("backups.saveRetention")}</Button></div> : null}</Reveal>
    </section>
    {/* The settings overlay takes Escape for itself, so the confirmation closes on it here. */}
    <dialog ref={dialog} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); dialog.current?.close(); } }} aria-labelledby="backup-confirm-title" className="w-[min(34rem,92vw)] space-y-4 rounded-lg bg-background p-6 text-foreground shadow-pop backdrop:bg-foreground/30"><h2 id="backup-confirm-title" className="text-lg font-semibold tracking-title">{action === "restore" ? t("backups.confirmRestoreTitle") : t("backups.confirmDeleteTitle")}</h2><p className="break-all font-mono text-xs text-muted-foreground">{selected?.id}</p>{action === "restore" ? <><p className="text-sm">{t("backups.restoreBody")}</p><p className="text-sm">{`${t("backups.countChats")} ${selected?.counts.chats} ${t("backups.divider")} ${t("backups.countMessages")} ${selected?.counts.messages} ${t("backups.divider")} ${t("backups.countAssets")} ${selected?.counts.assets} ${t("backups.divider")} ${t("backups.countDocuments")} ${selected?.counts.documents} ${t("backups.divider")} ${t("backups.countTasks")} ${selected?.counts.tasks}`}</p><p className="text-sm">{t("ui.assistants.assistantTemplates")}{selected?.counts.assistantTemplates ?? 0} {t("ui.backups.templatesConversationTemplateSnapshotsAreRestored")}</p>{selected?.counts.results ? <p className="text-sm">{tf("ui.backups.resultsAsConversations", { count: String(selected.counts.results) })}</p> : null}
      {selected?.models && (selected.models.restored.length > 0 || selected.models.removed.length > 0) && (
        <div className="space-y-1 rounded-lg bg-warning/5 p-3 text-sm text-warning shadow-hairline [overflow-wrap:anywhere]">
          <p>{t("backups.modelsRestoreNotice")}</p>
          {selected.models.restored.length > 0 && <p>{t("backups.modelsRestored")}{formatBackupModels(selected.models.restored)}</p>}
          {selected.models.removed.length > 0 && <p>{t("backups.modelsRemoved")}{formatBackupModels(selected.models.removed)}</p>}
        </div>
      )}
      <label className="block text-sm">{t("backups.restoreConfirmLabel")}<Input className="mt-1.5" aria-label={t("backups.restoreConfirmFieldLabel")} value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label></> : <p>{t("backups.deleteBackupBody")}</p>}<div className="flex justify-end gap-2"><Button autoFocus variant="outline" onClick={() => dialog.current?.close()}>{t("backups.cancelAction")}</Button><Button variant="destructive" disabled={busy || action === "restore" && confirmation !== t("backups.restoreConfirmWord")} onClick={confirm}>{action === "restore" ? t("backups.confirmRestore") : t("backups.confirmDeleteBackup")}</Button></div></dialog>
  </>;
}

function BackupRow({ backup, busy, onDownload, onRestore, onDelete }: { backup: Backup; busy: boolean; onDownload: () => void; onRestore: () => void; onDelete: () => void }) {
  useLocale();
  return <article {...removalKey(backup.id)} aria-label={`${t("backups.itemLabel")} ${backup.id}`} className="item-row data-row">
    <span className="item-row-icon"><Archive aria-hidden="true" /></span>
    <div className="flex min-w-0 flex-col gap-0.5"><p className="text-sm font-medium"><time dateTime={backup.createdAt} title={formatDateTime(backup.createdAt)}>{formatRelativeTime(backup.createdAt)}</time><span className="ml-2 text-xs font-normal text-muted-foreground">{formatDateTime(backup.createdAt)}</span></p><p className="truncate font-mono text-xs text-muted-foreground">{backup.id}</p></div>
    <span className="col-meta col-end">{formatBytes(backup.bytes)}</span>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" className="item-row-action" aria-label={tf("ui.assistants.moreActionsFor", { v0: formatDateTime(backup.createdAt) })} disabled={busy}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end"><DropdownMenuGroup>
        <DropdownMenuItem onSelect={onDownload}><Download aria-hidden="true" />{t("backups.download")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={onRestore}><RotateCcw aria-hidden="true" />{t("backups.restore")}</DropdownMenuItem>
      </DropdownMenuGroup><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onSelect={onDelete}><Trash2 aria-hidden="true" />{t("backups.deleteBackup")}</DropdownMenuItem></DropdownMenuContent>
    </DropdownMenu>
  </article>;
}
