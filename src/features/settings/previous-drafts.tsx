import { useState } from "react";
import { settingsRequest } from "./api-client";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { discardPreviousRecords, previousComposerRecords, type ChatStorageChange } from "@/features/chat/chat-storage";
import { previousChatCommands } from "@/features/commands/chat-commands";
import { storagePrefix } from "@/lib/workspace-client";
import { t } from "@/lib/locale";

function display(raw: string | null) {
  try { return JSON.stringify(JSON.parse(raw ?? "null"), null, 2); }
  catch { return raw ?? ""; }
}

export function PreviousDrafts() {
  const confirm = useConfirm();
  const [records, setRecords] = useState<(ChatStorageChange & { session?: boolean })[]>();
  const [failed, setFailed] = useState(false);
  if (!storagePrefix()) return null;
  async function inspect() {
    try {
      const previous = [...previousComposerRecords(), ...previousChatCommands()];
      // Validate after reading. A suspended window may have missed a newer
      // restore and must never offer that window's active drafts for deletion.
      await settingsRequest("/api/backups");
      setRecords(previous);
      setFailed(false);
    } catch { setRecords(undefined); setFailed(true); }
  }
  async function discard() {
    if (!records?.length || !await confirm({ title: t("backups.discardDrafts"), description: t("backups.discardWarning"), destructive: true })) return;
    try {
      await settingsRequest("/api/backups");
      const commands = records.filter(row => row.session);
      const drafts = records.filter(row => !row.session);
      if (commands.some(row => sessionStorage.getItem(row.key) !== row.expected)
        || (drafts.length && !discardPreviousRecords(drafts))) {
        setFailed(true);
        return;
      }
      for (const row of commands) sessionStorage.removeItem(row.key);
      await inspect();
    } catch { setFailed(true); }
  }
  return <section className="flex flex-col gap-2">
    <h2 className="text-sm font-medium">{t("backups.previousDrafts")}</h2>
    <p className="text-xs text-muted-foreground">{t("backups.previousDraftsHelp")}</p>
    <div className="flex gap-2">
      <Button size="sm" variant="outline" onClick={inspect}>{t("backups.inspectDrafts")}</Button>
      {records?.length ? <Button size="sm" variant="ghost" onClick={discard}>{t("backups.discardDrafts")}</Button> : null}
    </div>
    {failed && <p role="alert" className="text-sm text-destructive">{t("backups.previousDraftsError")}</p>}
    {records?.length === 0 && <p role="status" className="text-sm">{t("backups.noPreviousDrafts")}</p>}
    {records?.length ? <textarea readOnly aria-label={t("backups.previousDrafts")} rows={9} className="w-full rounded-lg bg-muted p-3 font-mono text-xs"
      value={records.map(row => row.key + "\n" + display(row.expected)).join("\n\n")} /> : null}
  </section>;
}
