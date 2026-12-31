"use client";
import { useLocale } from "@/lib/locale/client";
import { localizeMessage, t } from "@/lib/locale";
import { SettingsLink } from "@/features/settings/settings-context";
import type { DocumentIndexing, DocumentSummary } from "./document-client";
import type { IndexProgress } from "./index-maintenance";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ChevronRight, Settings2 } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import type { ReactNode } from "react";
import { RetrievalDiagnostics } from "@/components/knowledge/retrieval-diagnostics";

export function AutomaticIndexingNotice({ automatic }: { automatic: DocumentIndexing }) {
  useLocale();
  if (automatic.running) return <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
    <Spinner aria-hidden="true" className="size-3.5" />{t("ui.knowledge.index-status.buildingAutomatically")}
  </p>;
  if (!automatic.failed) return null;
  return <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    <span>{automatic.failure ? `${t("ui.knowledge.index-status.automaticStopped")} ${localizeMessage(automatic.failure.message)}` : t("ui.knowledge.index-status.automaticFailed")}</span>
    {automatic.failure?.fix ? <SettingsLink className="underline-offset-4 hover:underline" section={automatic.failure.fix === "apiKeys" ? "services" : "models"}>{t(automatic.failure.fix === "apiKeys" ? "chatPage.openApiKeys" : "chatPage.openModels")}</SettingsLink> : null}
  </div>;
}

/**
 * The one place in the app for how search works underneath: index progress and counts, what the
 * latest library search did, and the retrieval evaluation. Everywhere else says it in plain words.
 */
export function IndexStatus({ documents, progress, busy, automatic, needsRebuild, start, cancel, lastSearch, children }: { documents: DocumentSummary[]; progress: IndexProgress[]; busy: boolean; automatic: DocumentIndexing; needsRebuild: boolean; start: () => void; cancel: () => void; lastSearch?: unknown; children?: ReactNode }) {
  useLocale();
  const pending = documents.filter(document => document.semantic?.modelRef && document.semantic.indexed < document.semantic.total);
  const old = documents.filter(document => document.semantic?.lexicalCurrent === false);
  const indexing = busy && progress.some(item => item.status === "indexing");
  return <details className="settings-disclosure knowledge-disclosure group" data-testid="index-maintenance">
    <summary className="settings-disclosure-trigger flex flex-wrap gap-2 py-2"><Settings2 className="size-4 text-muted-foreground" aria-hidden="true" /><span>{t("ui.knowledge.index-status.indexMaintenance")}</span>{pending.length > 0 && <Badge variant="secondary">{t("ui.knowledge.index-status.pendingBuild")}{pending.length}</Badge>}{old.length > 0 && <Badge variant="warning">{t("ui.knowledge.index-status.needsUpdating")}{old.length}</Badge>}{indexing && <Badge variant="secondary"><Spinner className="size-3" aria-hidden="true" />{t("ui.knowledge.index-status.building")}</Badge>}<ChevronRight className="ml-auto size-3.5 text-muted-foreground transition-transform duration-[--dur-fast] group-open:rotate-90" aria-hidden="true" /></summary>
    <div className="flex flex-col gap-5 py-3">
    <section aria-label={t("ui.knowledge.index-status.indexSection")} className="flex flex-col gap-3">
    <h3 className="text-xs font-medium tracking-label">{t("ui.knowledge.index-status.indexSection")}</h3>
    {!needsRebuild && <AutomaticIndexingNotice automatic={automatic} />}
    <div className="flex flex-wrap gap-2"><Badge variant="outline">{t("ui.knowledge.index-status.pendingBuild")}{pending.length} {t("ui.knowledge.index-status.documents")}</Badge><Badge variant="outline">{t("ui.knowledge.document-library.localIndexNeedsUpdating")}{old.length} {t("conversations.counts.loadedUnit")}</Badge><Badge variant="outline">{t("ui.knowledge.index-status.staleVectors")}{documents.reduce((sum, document) => sum + (document.semantic?.stale ?? 0), 0)}</Badge><Badge variant="outline">{t("ui.knowledge.index-status.modelMismatch")}{documents.reduce((sum, document) => sum + (document.semantic?.differentModel ?? 0), 0)}</Badge><Badge variant="outline">{t("ui.knowledge.index-status.invalidVectors")}{documents.reduce((sum, document) => sum + (document.semantic?.invalid ?? 0), 0)}</Badge></div>
    <p className="max-w-3xl text-xs leading-6 text-muted-foreground">{t("ui.knowledge.index-status.selectAnEmbeddingModelInModels")}</p>
    <div className="flex flex-wrap gap-2"><Button type="button" size="sm" variant="outline" disabled={busy || automatic.running || needsRebuild || !pending.length} onClick={start}>{t("ui.knowledge.index-status.buildOrResumeInBulk")}</Button>{busy && progress.some(item => item.status === "indexing") ? <Button type="button" size="sm" variant="outline" onClick={cancel}>{t("ui.knowledge.index-status.cancelIndexing")}</Button> : null}</div>
    {progress.length ? <div className="flex flex-col gap-2"><p className="text-xs text-muted-foreground">{t("ui.knowledge.index-status.latestBuildOnThisPage")}</p><ul className="chat-list-scroll flex max-h-56 flex-col gap-2 overflow-y-auto text-xs leading-6">{progress.map(item => <li className="break-words" key={item.id}>{item.filename}：{{ waiting: t("ui.knowledge.index-status.waiting"), indexing: t("ui.knowledge.index-status.building"), complete: t("chat.tasks.statusDone"), failed: t("models.statusFailed"), paused: t("ui.knowledge.index-status.readyToResume"), cancelled: t("models.statusAborted") }[item.status]} · {item.indexed}/{item.total}{item.error ? ` · ${item.error}` : ""}</li>)}</ul></div> : null}
    </section>
    {lastSearch ? <section aria-label={t("ui.knowledge.index-status.lastSearch")} className="flex flex-col gap-2">
      <h3 className="text-xs font-medium tracking-label">{t("ui.knowledge.index-status.lastSearch")}</h3>
      <RetrievalDiagnostics value={lastSearch} inline />
    </section> : null}
    {children}
    </div>
  </details>;
}
