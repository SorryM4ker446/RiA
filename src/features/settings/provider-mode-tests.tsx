"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Field, FieldContent, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Status } from "@/components/ui/status";
import { localizeMessage, t, tf } from "@/lib/locale";
import { chatProbeLimit, modelProviders, type DirectProbeId, type GatewayChecks, type GatewayDraft } from "../../../electron/model-providers";
import { settingsRequest, jsonRequest } from "./api-client";
import { GatewayModelPicker } from "./gateway-model-picker";

type Action = "catalog" | "test" | "image" | "edit" | "embedding";
type Directory = { models?: string[]; imageModels?: string[]; embeddingModels?: string[] };
type Receipt = Directory & { passed?: boolean; checks?: GatewayChecks; error?: string };

export function CheckStatus({ label, result, pending }: { label: string; result?: boolean | null; pending?: boolean }) {
  return <span className="flex min-w-0 items-center justify-between gap-2 text-xs">
    {label}
    <Status tone={pending || result == null ? "neutral" : result ? "success" : "danger"}>
      {t(pending ? "settings.gateway.checking" : result == null ? "settings.gateway.untested"
        : result ? "settings.gateway.passed" : "settings.gateway.rejected")}
    </Status>
  </span>;
}

export function ProviderModeTests({ active, draft, providerId, onEditCheck, setBusy }: {
  active: boolean; draft?: GatewayDraft; providerId?: DirectProbeId; onEditCheck?: (passed?: boolean) => void;
  setBusy: (action: "mode" | null) => void;
}) {
  const confirm = useConfirm();
  const preset = providerId && modelProviders[providerId];
  const defaults: Pick<GatewayDraft, "imageModelId" | "embeddingModelId"> = preset?.probeDefaults ?? {};
  const [chat, setChat] = useState("");
  const [image, setImage] = useState(defaults.imageModelId ?? "");
  const [embedding, setEmbedding] = useState(defaults.embeddingModelId ?? "");
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState("");
  const [checks, setChecks] = useState<GatewayChecks>();
  const [results, setResults] = useState<Partial<Record<Action, boolean | "interrupted">>>({});
  const [pending, setPending] = useState<Action>();
  const inFlight = useRef<AbortController | null>(null);
  const { id, revision, baseURL, apiKey, protocol, name } = draft ?? {};
  const imageModel = preset?.modes.some(mode => mode === "image") ? image.trim() : draft?.imageModelId;
  const embeddingModel = preset?.modes.some(mode => mode === "embedding") ? embedding.trim() : draft?.embeddingModelId;
  const actions: Action[] = providerId ? ["catalog", "test"] : [];
  if (imageModel !== undefined) actions.push("image", "edit");
  if (embeddingModel !== undefined) actions.push("embedding");
  const model = (action: Action) => action === "embedding" ? embeddingModel : action === "test" ? chat.trim() : imageModel;
  const label = (action: Action) => t(action === "catalog" ? "settings.gateway.catalog" : action === "test" ? "settings.gateway.test"
    : action === "image" ? "settings.gateway.imageProbe" : action === "edit" ? "settings.gateway.editProbe" : "settings.gateway.embeddingProbe");

  useLayoutEffect(() => {
    setDirectory(undefined);
    setResults({});
    setChecks(undefined);
    setError("");
  }, [id, revision, baseURL, apiKey, protocol]);
  useLayoutEffect(() => {
    setPending(undefined);
    setError("");
    return () => { inFlight.current?.abort(); inFlight.current = null; };
  }, [active, id, revision, name, baseURL, apiKey, protocol, chat, draft?.modelId, imageModel, embeddingModel]);
  useLayoutEffect(() => {
    if (!pending) return;
    setBusy("mode");
    return () => setBusy(null);
  }, [pending, setBusy]);
  useLayoutEffect(() => { setResults(previous => ({ ...previous, image: undefined, edit: undefined })); }, [imageModel]);
  useLayoutEffect(() => { setResults(previous => ({ ...previous, embedding: undefined })); }, [embeddingModel]);

  async function run(action: Action) {
    if (!active || !draft || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const { signal } = controller;
    try {
      if (action !== "catalog") {
        const ok = await confirm({ title: label(action), action: t("settings.gateway.start"),
          description: tf(action === "test" ? "settings.gateway.testDetails" : "settings.gateway.paid",
            { model: model(action)!, host: new URL(draft.baseURL).host, count: chatProbeLimit(draft.protocol) }) });
        if (!ok || signal.aborted) return;
      }
      setPending(action);
      setError("");
      // A stopped attempt has no fresh receipt. Keep prior edit permissions
      // separate from the result of this particular test.
      setResults(previous => ({ ...previous, [action]: "interrupted" }));
      if (action === "test") setChecks(undefined);
      if (action === "catalog") setDirectory(undefined);
      const target: GatewayDraft = {
        id, revision, apiKey, name: draft.name, protocol: draft.protocol, baseURL: draft.baseURL,
        modelId: action === "test" ? chat.trim() : undefined,
        imageModelId: action === "image" || action === "edit" ? imageModel : undefined,
        embeddingModelId: action === "embedding" ? embeddingModel : undefined,
      };
      const response = await settingsRequest<Receipt>("/api/models/gateway", {
        ...jsonRequest("POST", { action, providerId, draft: target }), signal,
      });
      if (signal.aborted) return;
      if (response.error) setError(localizeMessage(response.error));
      if (action === "catalog" && response.models) setDirectory(response);
      if (action === "test") setChecks(response.checks);
      const passed = action === "catalog" ? !!response.models : action === "test" ? response.checks?.basic : response.passed;
      setResults(previous => ({ ...previous, [action]: response.error ? "interrupted" : passed ?? "interrupted" }));
      if (action === "edit" && !response.error && typeof response.passed === "boolean") onEditCheck?.(response.passed);
    } catch (cause) {
      if (!signal.aborted) {
        setResults(previous => ({ ...previous, [action]: "interrupted" }));
        setError(cause instanceof Error ? cause.message : t("settings.gateway.failed"));
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setPending(undefined);
      }
    }
  }

  if (!actions.length) return null;
  const count = (directory?.models?.length ?? 0) + (directory?.imageModels?.length ?? 0) + (directory?.embeddingModels?.length ?? 0);
  const fields = [
    { key: "modelId", value: chat, models: directory?.models, change: (value: string) => {
      setChat(value);
      setChecks(undefined);
      setResults(previous => ({ ...previous, test: undefined }));
    } },
    { key: "imageModelId", value: image, models: directory?.imageModels, change: setImage },
    { key: "embeddingModelId", value: embedding, models: directory?.embeddingModels, change: setEmbedding },
  ] as const;
  return <details className="settings-disclosure min-w-0 text-xs">
    <summary className="settings-disclosure-trigger">
      <span>{t("settings.gateway.probes")}</span>
      {pending && <span role="status" className="inline-flex items-center gap-1.5 text-xs">
        <Spinner aria-hidden="true" />{label(pending)} · {t("settings.gateway.checking")}
      </span>}
      <ChevronDown aria-hidden="true" className="ml-auto size-4 shrink-0" />
    </summary>
    <div className="flex flex-col gap-3 pt-2">
      {providerId && <FieldGroup className="gap-3">
        {fields.map(({ key, value, change, models }) => {
          if ((key === "imageModelId" && imageModel === undefined) || (key === "embeddingModelId" && embeddingModel === undefined)) return null;
          const title = t(`settings.gateway.${key}`);
          const id = "probe-" + key;
          return <Field key={key} orientation="horizontal" className="settings-field" data-disabled={!!pending}>
            <FieldContent><FieldLabel htmlFor={id}>{title}</FieldLabel></FieldContent>
            <div className="flex min-w-0 flex-1 flex-wrap gap-2">
              <Input className="min-w-0 flex-1 basis-44" id={id} disabled={!!pending} value={value} maxLength={200}
                autoComplete="off" spellCheck={false} onChange={event => change(event.target.value)}
                onKeyDown={event => {
                  // Enter edits a probe ID and must never restart the local service.
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
                }} />
              {!!models?.length && <GatewayModelPicker models={models} value={value} disabled={!!pending}
                label={title + " · " + t("settings.gateway.selectModel")} onChange={change} />}
            </div>
          </Field>;
        })}
      </FieldGroup>}
      {actions.map(action => {
        const result = results[action] ?? (action === "edit" ? draft?.imageEditing : undefined);
        return <div key={action} className="flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="outline" disabled={!active || !!pending || (action !== "catalog" && !model(action))}
            onClick={() => void run(action)}>
            {pending === action && <Spinner aria-hidden="true" data-icon="inline-start" />}{label(action)}
          </Button>
          <Status role="status" tone={pending === action || result == null ? "neutral"
            : result === "interrupted" ? "warning" : result ? "success" : "danger"}>{pending === action ? t("settings.gateway.checking")
            : result === "interrupted" ? t("settings.gateway.interrupted")
            : action === "catalog" && directory ? tf("settings.gateway.catalogMatches", { count })
            : action === "test" && checks ? t("settings.gateway.basic") + " · " + t(checks.basic ? "settings.gateway.passed" : "settings.gateway.rejected")
            : t(result == null ? "settings.gateway.untested" : result ? "settings.gateway.passed" : "settings.gateway.rejected")}</Status>
        </div>;
      })}
      {checks && <div role="status" className="surface grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-x-6 gap-y-2 p-3">
        {(["stream", "tools", "result", "image", "toolImage"] as const).map(key =>
          <CheckStatus key={key} label={t(`settings.gateway.${key}`)} result={checks[key]} />)}
      </div>}
      {error && <p role="alert" className="wrap-anywhere text-destructive">{error}</p>}
      {draft?.imageEditing != null && onEditCheck && !pending && <>
        {results.edit === "interrupted" && <p className="text-muted-foreground">{t("settings.gateway.checkKept")}</p>}
        <Button className="self-end" size="sm" variant="ghost" disabled={!active} onClick={() => {
          setResults(previous => ({ ...previous, edit: undefined }));
          setError("");
          onEditCheck(undefined);
        }}>{t("settings.gateway.clearEditCheck")}</Button>
      </>}
      {pending && <Button className="self-end" size="sm" variant="ghost" onClick={() => inFlight.current?.abort()}>{t("settings.gateway.stop")}</Button>}
    </div>
  </details>;
}
