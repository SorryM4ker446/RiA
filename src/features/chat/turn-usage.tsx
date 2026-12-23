import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { t, tf } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";

type Usage = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  missingInput: number;
  missingOutput: number;
  providerUsd: number;
  configuredUsd: number;
  providerCalls: number;
  configuredCalls: number;
  pending: number;
  active: boolean;
  incomplete: boolean;
};

function usd(amount: number) {
  return amount > 0 && amount < 0.000001 ? "<$0.000001" : `$${amount.toFixed(6)}`;
}

// The parent keys this view by conversation and stages. A refresh can retain
// the last reading, but a different turn always starts with a clean slate.
export function TurnUsage({ chatId, ids }: { chatId: string; ids: string }) {
  const locale = useLocale();
  const [usage, setUsage] = useState<Usage | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const response = await fetch(`/api/conversations/${encodeURIComponent(chatId)}/turn-usage?${new URLSearchParams({ ids })}`, {
          signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error();
        const { data }: { data: Usage | null } = await response.json();
        if (controller.signal.aborted) return;
        setUsage(data);
        setFailed(false);
        if (data?.active) timer = setTimeout(load, 1500);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [chatId, ids, retry]);

  const error = failed ? <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
    <span role="status">{t("chat.turnUsage.failed")}</span>
    <Button type="button" variant="outline" size="sm" onClick={() => { setFailed(false); setRetry(value => value + 1); }}>{t("ui.chat.chat-toolbar.retry")}</Button>
  </div> : null;
  if (!usage) return error;

  const known = usage.providerCalls + usage.configuredCalls;
  const unknown = usage.calls - known - usage.pending;
  const tokens = (amount: number, missing: number) => {
    if (missing === usage.calls) return t("models.unknown");
    const value = amount.toLocaleString(locale);
    return missing ? tf("chat.turnUsage.partial", { value, count: missing }) : value;
  };
  return <section aria-label={t("chat.turnUsage.title")} className="min-w-0 space-y-1 text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">
    <div className="flex flex-wrap justify-between gap-x-2 font-medium">
      <span>{t("chat.turnUsage.title")}</span>
      <span className="text-muted-foreground">{tf("chat.turnUsage.calls", { count: usage.calls })}</span>
    </div>
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
      <div><dt className="text-muted-foreground">{t("chat.turnUsage.input")}</dt><dd>{tokens(usage.inputTokens, usage.missingInput)}</dd></div>
      <div><dt className="text-muted-foreground">{t("chat.turnUsage.output")}</dt><dd>{tokens(usage.outputTokens, usage.missingOutput)}</dd></div>
      <div className="col-span-2 flex flex-wrap justify-between gap-x-2">
        <dt>{t("models.usage.knownCost")}</dt><dd>{known ? usd(usage.providerUsd + usage.configuredUsd) : t("models.unknown")}</dd>
      </div>
    </dl>
    <p className="flex flex-wrap gap-x-3 text-muted-foreground">
      {usage.providerCalls > 0 ? <span>{t("models.costSourceProvider")} {usd(usage.providerUsd)}</span> : null}
      {usage.configuredCalls > 0 ? <span>{t("models.costSourceConfigured")} {usd(usage.configuredUsd)}</span> : null}
      {unknown > 0 ? <span>{tf("chat.turnUsage.unknown", { count: unknown })}</span> : null}
      {usage.pending > 0 ? <span>{tf("chat.turnUsage.pending", { count: usage.pending })}</span> : null}
    </p>
    {usage.incomplete ? <p className="text-muted-foreground">{t("chat.turnUsage.incomplete")}</p> : null}
    {error}
  </section>;
}
