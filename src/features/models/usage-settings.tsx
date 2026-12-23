"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { UsageHistory, UsageSourceFilter, type UsageRow } from "@/features/models/usage-history";
import { settingsRequest } from "@/features/settings/api-client";
import { t } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";

type Usage = {
  recent: UsageRow[];
  totals: { requests: number; inputTokens: number | null; outputTokens: number | null; costUsd: number | null; unknownCostRequests: number };
};

const cost = (value: number | null) => value === null ? t("models.unknown") : `$${value.toFixed(6)}`;

/** Model calls, tokens and cost over the last 30 days, optionally for one source. */
export function UsageSettings() {
  useLocale();
  const [request, setRequest] = useState({ source: "all", busy: true, error: "" });
  const [shown, setShown] = useState<(Usage & { source: string }) | null>(null);
  const active = useRef<AbortController | null>(null);

  // Selection, retry and focus refresh share one owner. Keep the last successful
  // result (including its source) intact until both totals and records arrive.
  const load = useCallback(async (source: string) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setRequest({ source, busy: true, error: "" });
    try {
      const path = source === "all" ? "/api/usage" : `/api/usage?source=${source}`;
      const { data } = await settingsRequest<{ data: Usage }>(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!data?.totals || !Array.isArray(data.recent)) throw new Error(t("ui.models.couldNotLoadUsage"));
      setShown({ source, totals: data.totals, recent: data.recent });
      setRequest({ source, busy: false, error: "" });
    } catch (cause) {
      if (!controller.signal.aborted) {
        const error = cause instanceof Error && cause.message || t("ui.models.couldNotLoadUsage");
        setRequest({ source, busy: false, error });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, []);

  useEffect(() => {
    void load("all");
    return () => active.current?.abort();
  }, [load]);
  useRefreshOnReturn(() => { if (!active.current) return load(request.source); });

  const filter = { ...request, displayedSource: shown?.source, onLoad: load };
  const totals = shown?.totals;
  return <>
    <PageHeader level={2} title={t("ui.settingsOverlay.usage")} description={t("models.usageTitle")}
      actions={<UsageHistory rows={shown?.recent} filter={filter} />} />
    <section id="model-usage" className="flex flex-col gap-5" aria-label={t("models.usageLabel")}>
      <UsageSourceFilter {...filter} />
      <dl className="stat-grid" aria-busy={request.busy}>
        {[
          { label: t("models.usage.calls"), value: totals && `${totals.requests} ${t("models.usage.times")}` },
          { label: t("models.usage.input"), value: totals && `${totals.inputTokens ?? t("models.unknown")} Token` },
          { label: t("models.usage.output"), value: totals && `${totals.outputTokens ?? t("models.unknown")} Token` },
          { label: t("models.usage.knownCost"), value: totals && cost(totals.costUsd) },
          { label: t("models.usage.unknownCost"), value: totals && `${totals.unknownCostRequests} ${t("models.usage.times")}` },
        ].map((metric) => (
          <div key={metric.label}>
            <dt>{metric.label}</dt>
            <dd className="!text-base">{metric.value ?? "—"}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{t("models.usageNote")}</p>
    </section>
  </>;
}
