"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SelectField, SelectOption } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Status } from "@/components/ui/status";
import { needsModelId } from "@/features/models/model-label";
import { formatList, localizeMessage, t, tf } from "@/lib/locale";
import type { ModelPreferences } from "@/lib/models/preferences-schema";
import { chatProbeLimit, gatewayBaseURL, gatewayPath, maxGatewayChecks, type GatewayChecks, type GatewayDraft, type GatewayProtocol, type GatewayView } from "../../../electron/model-providers";
import { jsonRequest, settingsRequest } from "./api-client";
import { savedImageCheck, type GatewayEdit, type gatewayForm } from "./gateway-editor";
import { GatewayModelPicker } from "./gateway-model-picker";
import { CheckStatus, ProviderModeTests } from "./provider-mode-tests";

export type GatewayAction = "catalog" | "test" | "mode";
type ProbeResponse = { models?: string[]; checks?: GatewayChecks; error?: string };
const checks = ["basic", "stream", "tools", "result", "image", "toolImage"] as const;
const protocols: Record<GatewayProtocol, string> = {
  responses: "Responses", messages: "Messages", "chat-completions": "Chat Completions",
};

export function GatewayModels({ saved, models, affected }: { saved: GatewayView; models: ModelPreferences | null; affected: boolean }) {
  if (!models) return <span className="block text-xs text-muted-foreground">{t("settings.gateway.unknown")}</span>;
  const items = models.library.filter(model => model.providerId === saved.id);
  const labels = [
    [models.chat.model, t("models.defaultModelShort")],
    [models.chat.fallback, t("models.fallbackModelShort")],
    [models.auxiliary, t("models.auxiliaryModelLabel")],
    [models.image.model, t("settings.gateway.imageDefault")],
    [models.image.fallback, t("settings.gateway.imageFallback")],
    [models.embedding, t("settings.gateway.embeddingDefault")],
  ] as const;
  return <span className="block text-xs text-muted-foreground">
    {tf(affected ? "settings.gateway.impact" : "settings.gateway.linkedModels", { count: items.length })}
    {items.length > 0 && <span className="chat-list-scroll mt-1 block max-h-28 overflow-y-auto overscroll-contain">
      {items.map(item => {
        const roles = labels.filter(([ref]) => ref?.providerId === saved.id && ref.modelId === item.modelId).map(([, role]) => role);
        return <span key={item.modelId} className="block py-0.5 wrap-anywhere">
          {item.name}{needsModelId(item) && " · " + item.modelId}
          {roles.length > 0 && <strong className="text-foreground"> · {formatList(roles)}</strong>}
        </span>;
      })}
    </span>}
  </span>;
}

export function GatewayFields({ form, models, active, locked, encryptionAvailable, onChange, busy, setBusy }: {
  form: ReturnType<typeof gatewayForm>;
  models: ModelPreferences | null;
  active: boolean;
  locked: boolean;
  encryptionAvailable: boolean;
  onChange: (edit: GatewayEdit) => void;
  busy: GatewayAction | null;
  setBusy: (action: GatewayAction | null) => void;
}) {
  const confirm = useConfirm();
  const { draft, saved, savedTargetChecks, errors, needsKey, replacing, remove, payload } = form;
  const disabled = locked || !encryptionAvailable;
  const testing = busy === "mode" || busy === "test";
  const previous = draft.modelChecks?.find(row => row.modelId === draft.modelId);
  const full = !previous && (draft.modelChecks?.length ?? 0) >= maxGatewayChecks;
  const baseURL = gatewayBaseURL(draft.baseURL);
  const [catalog, setCatalog] = useState<string[] | null>();
  const [error, setError] = useState<{ action: "test" | "catalog"; message: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    if (!request.current) return;
    request.current.abort();
    request.current = null;
    setBusy(null);
  }, [setBusy]);

  // A dirty tab stays mounted when hidden. Stop its request in both cases.
  useLayoutEffect(() => cancel, [active, cancel]);

  function edit(patch: Partial<GatewayDraft>) {
    cancel();
    setError(null);
    const targetChanged = (patch.baseURL !== undefined && gatewayBaseURL(patch.baseURL) !== baseURL)
      || (patch.protocol !== undefined && patch.protocol !== draft.protocol);
    const next = { ...draft, ...patch };
    if (targetChanged) next.apiKey = undefined;
    const original = saved && !next.apiKey && gatewayBaseURL(next.baseURL) === saved.baseURL && next.protocol === saved.protocol;
    if (targetChanged || "apiKey" in patch || "imageModelId" in patch) {
      next.imageEditing = original ? savedImageCheck(saved, savedTargetChecks, next.imageModelId) : undefined;
    }
    if (targetChanged || "apiKey" in patch) {
      setCatalog(undefined);
      next.modelChecks = original ? savedTargetChecks?.modelChecks : undefined;
    }
    onChange({ draft: next, savedTargetChecks, remove: false });
  }

  function recordCheck(receipt?: GatewayChecks) {
    const modelChecks = draft.modelChecks?.filter(row => row.modelId !== draft.modelId) ?? [];
    if (receipt && draft.modelId) modelChecks.push({ modelId: draft.modelId, checks: receipt });
    onChange({ draft: { ...draft, modelChecks: modelChecks.length ? modelChecks : undefined }, savedTargetChecks, remove: false });
  }

  async function run(action: "test" | "catalog") {
    if (!payload || !active || disabled || request.current || busy || (action === "test" && (!payload.modelId || full))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    try {
      if (action === "test" && !await confirm({
        title: t("settings.gateway.confirmTest"),
        description: <span className="wrap-anywhere">{tf("settings.gateway.testDetails", {
          host: new URL(payload.baseURL).host, model: payload.modelId!, count: chatProbeLimit(payload.protocol),
        })}</span>,
        action: t("settings.gateway.start"),
      })) return;
      if (signal.aborted) return;
      setBusy(action);
      setError(null);
      if (action === "catalog") setCatalog(undefined);
      const response = await settingsRequest<ProbeResponse>("/api/models/gateway", {
        ...jsonRequest("POST", { action, draft: payload }), signal,
      });
      if (signal.aborted) return;
      if (action === "catalog") setCatalog(response.models ?? null);
      else if (!response.error && response.checks) recordCheck(response.checks);
      if (response.error || !(action === "catalog" ? response.models : response.checks)) {
        setError({ action, message: response.error || t("settings.gateway.failed") });
      }
    } catch (cause) {
      if (!signal.aborted) {
        if (action === "catalog") setCatalog(null);
        setError({ action, message: cause instanceof Error ? cause.message : t("settings.gateway.failed") });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(null);
      }
    }
  }

  return <>
    <fieldset className="flex min-w-0 flex-col gap-4" disabled={disabled || remove}>
      <Field orientation="horizontal" className="settings-field" data-invalid={!!errors.name}>
        <FieldContent><FieldLabel htmlFor="gateway-name">{t("settings.gateway.name")}</FieldLabel></FieldContent>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Input disabled={testing} id="gateway-name" autoComplete="off" maxLength={80} placeholder={t("settings.gateway.nameExample")}
            value={draft.name} aria-invalid={!!errors.name} onChange={event => edit({ name: event.target.value })} />
          {errors.name && <FieldError>{errors.name}</FieldError>}
        </div>
      </Field>
      <Field orientation="horizontal" className="settings-field">
        <FieldContent><FieldLabel htmlFor="gateway-protocol">{t("settings.gateway.protocol")}</FieldLabel></FieldContent>
        <SelectField id="gateway-protocol" className="flex-1" value={draft.protocol} disabled={disabled || remove || testing}
          onValueChange={protocol => edit({ protocol: protocol as GatewayProtocol })}>
          {Object.entries(protocols).map(([id, label]) => <SelectOption key={id} value={id} hint={gatewayPath(id as GatewayProtocol)}>{label}</SelectOption>)}
        </SelectField>
      </Field>
      <Field orientation="horizontal" className="settings-field" data-invalid={!!errors.baseURL}>
        <FieldContent><FieldLabel htmlFor="gateway-url">{t("settings.gateway.baseURL")}</FieldLabel></FieldContent>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Input disabled={testing} id="gateway-url" autoComplete="off" spellCheck={false} maxLength={2048} placeholder="https://api.example.com/v1"
            value={draft.baseURL} aria-invalid={!!errors.baseURL} onChange={event => edit({ baseURL: event.target.value })} />
          {errors.baseURL ? <FieldError>{errors.baseURL}</FieldError> : <FieldDescription className="wrap-anywhere">
            {t("settings.gateway.endpoint")} · <bdi>{baseURL || "https://api.example.com/v1"}{gatewayPath(draft.protocol)}</bdi>
          </FieldDescription>}
        </div>
      </Field>
      <Field orientation="horizontal" className="settings-field" data-invalid={!!errors.apiKey}>
        <FieldContent><FieldLabel htmlFor="gateway-key">{t("settings.gateway.key")}</FieldLabel></FieldContent>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Input disabled={testing} id="gateway-key" type="password" autoComplete="off" maxLength={4096} value={draft.apiKey ?? ""}
            aria-invalid={!!errors.apiKey} placeholder={t(needsKey ? "settings.gateway.keyRequired" : "settings.keepKey")}
            onChange={event => edit({ apiKey: event.target.value || undefined })} />
          {errors.apiKey && <FieldError>{errors.apiKey}</FieldError>}
          {replacing && <FieldDescription>{t("settings.gateway.newKey")}</FieldDescription>}
        </div>
      </Field>
      <Field orientation="horizontal" className="settings-field">
        <FieldContent><FieldTitle>{t("settings.gateway.catalogCheck")}</FieldTitle></FieldContent>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={!payload || !!busy} onClick={() => run("catalog")}>
              {busy === "catalog" && <Spinner aria-hidden="true" data-icon="inline-start" />}{t("settings.gateway.catalog")}
            </Button>
            {!!catalog?.length && <GatewayModelPicker models={catalog} value={draft.modelId}
              disabled={disabled || remove || testing} onChange={modelId => edit({ modelId })} />}
          </div>
          <FieldDescription>{t(catalog && !catalog.length ? "settings.gateway.catalogEmpty" : "settings.gateway.catalogOnly")}</FieldDescription>
        </div>
      </Field>
      <Field orientation="horizontal" className="settings-field" data-invalid={!!errors.modelId}>
        <FieldContent><FieldLabel htmlFor="gateway-model">{t("settings.gateway.modelId")}</FieldLabel></FieldContent>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Input disabled={testing} id="gateway-model" list="gateway-tested-models" autoComplete="off" spellCheck={false} maxLength={200} placeholder={t("settings.gateway.modelHint")}
            aria-invalid={!!errors.modelId} value={draft.modelId ?? ""} onChange={event => edit({ modelId: event.target.value || undefined })} />
          <datalist id="gateway-tested-models" aria-label={t("settings.gateway.tested")}>
            {draft.modelChecks?.map(row => <option key={row.modelId} value={row.modelId} />)}
          </datalist>
          {errors.modelId && <FieldError>{errors.modelId}</FieldError>}
          {full && <FieldError>{t("settings.gateway.limit")}</FieldError>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={full || !payload?.modelId || !!busy} onClick={() => run("test")}>
              {busy === "test" && <Spinner aria-hidden="true" data-icon="inline-start" />}{t("settings.gateway.test")}
            </Button>
            <FieldDescription className="min-w-0 flex-1 basis-40">{tf("settings.gateway.fee", { count: chatProbeLimit(draft.protocol) })}</FieldDescription>
            {previous && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => recordCheck()}>{t("settings.gateway.clearCheck")}</Button>}
          </div>
        </div>
      </Field>
      {busy && busy !== "mode" && <Button className="self-end" size="sm" variant="ghost" onClick={() => {
        cancel();
        setError({ action: busy, message: t("settings.gateway.interrupted") });
      }}>{t("settings.gateway.stop")}</Button>}
      {error && <FieldError className="wrap-anywhere">{localizeMessage(error.message)}</FieldError>}
      {error?.action === "test" && previous && <FieldDescription>{t("settings.gateway.checkKept")}</FieldDescription>}
      <div role="status" className="surface grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-x-6 gap-y-2 p-3">
        <CheckStatus label={t("settings.gateway.catalogCheck")} pending={busy === "catalog"}
          result={catalog === undefined ? null : !!catalog} />
        {checks.map(key => key === "toolImage" && draft.protocol === "chat-completions"
          ? <span key={key} className="flex items-center justify-between gap-2 text-xs">{t("settings.gateway.toolImage")}<Status tone="neutral">{t("settings.gateway.unsupported")}</Status></span>
          : <CheckStatus key={key} label={t(`settings.gateway.${key}`)} pending={busy === "test"} result={previous?.checks[key]} />)}
      </div>
      {draft.protocol !== "messages" && <details className="settings-disclosure">
        <summary className="settings-disclosure-trigger">
          {t("settings.gateway.advanced")}<ChevronDown aria-hidden="true" className="ml-auto size-4" />
        </summary>
        <div className="flex flex-col gap-3 pt-2">
          <FieldDescription className="text-xs">{t("settings.gateway.advancedHint")}</FieldDescription>
          {(["imageModelId", "embeddingModelId"] as const).map(key => (
            <Field key={key} orientation="horizontal" className="settings-field" data-invalid={!!errors[key]}>
              <FieldContent><FieldLabel htmlFor={key}>{t(`settings.gateway.${key}`)}</FieldLabel></FieldContent>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Input disabled={testing} id={key} autoComplete="off" spellCheck={false} maxLength={200} value={draft[key] ?? ""}
                  aria-invalid={!!errors[key]} onChange={event => edit({ [key]: event.target.value || undefined })} />
                {errors[key] && <FieldError>{errors[key]}</FieldError>}
              </div>
            </Field>
          ))}
          <ProviderModeTests draft={payload ?? undefined} setBusy={setBusy} onEditCheck={imageEditing => edit({ imageEditing })}
            active={active && !disabled && !remove && !!payload && (!busy || busy === "mode")} />
        </div>
      </details>}
      <FieldDescription className="text-xs">{t("settings.gateway.modelsHint")}</FieldDescription>
    </fieldset>
    {saved && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-destructive">
          <Checkbox checked={remove} disabled={locked || testing} onCheckedChange={checked => {
            cancel();
            onChange({ draft, savedTargetChecks, remove: checked === true });
          }} />
          {t("settings.gateway.remove")}
        </label>
      </div>
      {(remove || replacing) && <p className="text-xs text-destructive wrap-anywhere">
        {tf(remove ? "settings.gateway.removed" : "settings.gateway.replaced", { name: saved.name })}
      </p>}
      <GatewayModels saved={saved} models={models} affected={form.changed} />
    </>}
  </>;
}
