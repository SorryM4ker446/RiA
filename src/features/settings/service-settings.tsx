"use client";
import { useLocale } from "@/lib/locale/client";

import { formatList, t, tf, localizeMessage } from "@/lib/locale";

import { FormEvent, useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, ShieldCheck, KeyRound } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { PageHeader } from "@/components/layout/page-header";
import { Reveal } from "@/components/ui/reveal";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { SettingsSection } from "@/features/settings/settings-section";
import { SettingsLink, useSettingsContext, useSettingsDirty, useSettingsProvider } from "@/features/settings/settings-context";
import { ProviderPicker } from "@/features/settings/provider-picker";
import { gatewayEdit, gatewayForm, newGatewayId, type GatewayEdit } from "./gateway-editor";
import { GatewayFields, GatewayModels, type GatewayAction } from "./gateway-fields";
import { ProviderModeTests } from "./provider-mode-tests";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { jsonRequest, settingsRequest } from "@/features/settings/api-client";
import { announceModelPreferencesChanged, onModelPreferencesChanged, shareCatalogRefresh, type CatalogResponse } from "@/features/models/preference-events";
import { libraryModel, savedLibraryModel, type LibraryMode, type ModelPreferences, type ProviderId } from "@/lib/models/preferences-schema";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";
import { hasAnyProviderKey, modelProviders, normalizeProviderApiKey, providerCredentials, supportsDirectProbe, type ProviderKeyInput } from "../../../electron/model-providers";

/** Scrolls to a part of this section without writing a fragment into the page's address. */
function scrollToPart(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

type ModelResponse = { data: ModelPreferences };

// Share the first library read with the settings tab, but keep the entire
// refresh alive when that tab closes. A new desktop service replaces the page.
function readModelsAfterRestart(changed: string[], settings: Promise<DesktopSettingsView>) {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  window.addEventListener("pagehide", cancel);
  const models = settingsRequest<ModelResponse>("/api/models", { signal });
  void Promise.allSettled([settings, models]).then(async ([service, library]) => {
    if (signal.aborted || service.status !== "fulfilled" || library.status !== "fulfilled") return;
    await refreshChangedCatalogs(changed, service.value, library.value.data, signal);
  }).finally(() => window.removeEventListener("pagehide", cancel));
  return models;
}

// Only refresh categories already in use. Gateway image and embedding IDs
// are manual settings, so only its chat directory needs a network read.
async function refreshChangedCatalogs(changed: readonly string[], settings: DesktopSettingsView, models: ModelPreferences, signal: AbortSignal) {
  const requests: { providerId: ProviderId; mode?: LibraryMode; modes: readonly LibraryMode[] }[] = [];
  for (const id of new Set(changed)) {
    const field = providerCredentials.find(item => item.id === id);
    const providerId = field ? settings[field.configured] && field.id : settings.gateways?.find(item => item.id === id && item.hasKey)?.id;
    if (!providerId) continue;
    const used = new Set(models.library.filter(model => model.providerId === providerId).flatMap(model => model.modes));
    const supported = field?.modes ?? ["chat"] as const;
    const modes = supported.filter(mode => used.has(mode));
    if (field && modes.length === supported.length) requests.push({ providerId, modes });
    else for (const mode of modes) requests.push({ providerId, mode, modes: [mode] });
  }
  if (!requests.length) return;
  const results = await Promise.allSettled(requests.map(({ providerId, mode, modes }) => shareCatalogRefresh({
    providerId, modes, signal,
    request: settingsRequest<CatalogResponse>("/api/models/catalog", { ...jsonRequest("POST", { providerId, mode }), signal }),
  })));
  if (!signal.aborted && results.some(result => result.status === "fulfilled")) announceModelPreferencesChanged();
}

/**
 * Provider keys and connection options. Models and their defaults are chosen
 * in the models section; the readiness list here only says how far that is.
 */
export function ServiceSettings({ active = true }: { active?: boolean }) {
  useLocale();
  const windowDesktop = useDesktopRuntime();
  const { unsavedSections, saving } = useSettingsContext();
  const [selected, selectProvider, openProvider] = useSettingsProvider("services");
  const confirm = useConfirm();
  const [settings, setSettings] = useState<DesktopSettingsView | null>(null);
  const [modelState, setModelState] = useState<ModelPreferences | null>(null);
  const [modelVersion, setModelVersion] = useState(0);
  const initialModels = useRef<Promise<ModelResponse> | null>(null);
  const [keyEdits, setKeyEdits] = useState<ProviderKeyInput>({});
  const [gateway, setGateway] = useState<GatewayEdit | null>(null);
  const [checking, setChecking] = useState<GatewayAction | null>(null);
  const [outboundProxyUrl, setOutboundProxyUrl] = useState("");
  const [webFakeIpDoh, setWebFakeIpDoh] = useState(false);
  const [openrouterSiteName, setOpenrouterSiteName] = useState("");
  const [openrouterHttpReferer, setOpenrouterHttpReferer] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // A library write can finish while this tab is open. Wait for the write
  // before showing which models and defaults a connection change affects.
  const readModels = active && !saving;
  if (!readModels && modelState) setModelState(null);
  useEffect(() => onModelPreferencesChanged(() => {
    initialModels.current = null;
    setModelVersion(version => version + 1);
  }), []);
  useEffect(() => {
    if (!settings) return;
    const initial = initialModels.current;
    initialModels.current = null;
    if (!readModels) return;
    const controller = new AbortController();
    const { signal } = controller;
    const request = initial ?? settingsRequest<ModelResponse>("/api/models", { signal });
    request.then(models => { if (!signal.aborted) setModelState(models.data); })
      .catch(() => { if (!signal.aborted) setModelState(null); });
    return () => controller.abort();
  }, [readModels, settings, modelVersion]);

  useEffect(() => {
    const bridge = window.riaDesktop;
    if (!bridge) return;
    let current = true;
    const service = bridge.getSettings();
    // Claim the restart once, before an IPC or HTTP read can outlive this tab.
    const startup = new URL(window.location.href);
    if (startup.searchParams.get("saved") === "1" && startup.searchParams.has("refresh")) {
      initialModels.current = readModelsAfterRestart(startup.searchParams.getAll("refresh"), service);
      startup.searchParams.delete("refresh");
      window.history.replaceState(null, "", `${startup.pathname}${startup.search}${startup.hash}`);
    }
    service
      .then(loadedSettings => {
        if (!current) return;
        setSettings(loadedSettings);
        setOutboundProxyUrl(loadedSettings.outboundProxyUrl);
        setWebFakeIpDoh(loadedSettings.webFakeIpDoh === true);
        setOpenrouterSiteName(loadedSettings.openrouterSiteName);
        setOpenrouterHttpReferer(loadedSettings.openrouterHttpReferer);
        // The desktop shell reopens settings with `saved=1` after a restart, or
        // `welcome=1` on a first run. Each is said once: the flag leaves the
        // address as soon as it is read, so reopening settings later is quiet.
        const url = new URL(window.location.href);
        if (url.searchParams.get("saved") === "1") {
          setNotice(t("settings.notice.saved"));
        } else if (url.searchParams.get("restarted") === "1") setNotice(t("settings.notice.restarted"));
        else if (url.searchParams.get("welcome") === "1" && !loadedSettings.unreadableKeys?.length
          && !loadedSettings.gateways?.some(item => !item.hasKey)) setNotice(t("settings.notice.welcome"));
        if (url.searchParams.has("saved") || url.searchParams.has("restarted") || url.searchParams.has("welcome")) {
          url.searchParams.delete("saved");
          url.searchParams.delete("restarted");
          url.searchParams.delete("welcome");
          window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
        }
      })
      .catch((loadError) => { if (current) setError(loadError instanceof Error ? loadError.message : t("settings.error.load")); })
      .finally(() => { if (current) setIsLoading(false); });
    return () => { current = false; };
  }, []);

  const modelCount = modelState?.library.length ?? 0;
  const gateways = settings?.gateways ?? [];
  const pending = gateway && gatewayForm(gateway, gateways);
  const pendingId = pending ? pending.draft.id ?? newGatewayId : null;
  const pendingName = (pending?.remove ? pending.saved?.name : pending?.draft.name.trim()) || t("settings.gateway.new");
  const credentials = providerCredentials.map(item => ({
    ...item, key: keyEdits[item.clear] ? undefined : normalizeProviderApiKey(keyEdits[item.input]),
  }));
  const providers = [...credentials.map(item => ({
    providerId: item.id, displayName: item.displayName, configured: Boolean(settings?.[item.configured]),
    unreadable: settings?.unreadableKeys?.includes(item.id),
    pending: item.key !== undefined || !!keyEdits[item.clear],
  })), ...gateways.map(item => ({
    providerId: item.id, displayName: item.name, configured: item.hasKey, unreadable: !item.hasKey, detail: item.baseURL, pending: item.id === pendingId,
  })), ...(pendingId === newGatewayId ? [{
    providerId: newGatewayId, displayName: pendingName, configured: false, unreadable: false, pending: true,
  }] : [])];
  const current = providers.find(item => item.providerId === selected) ?? providers.find(item => item.configured)
    ?? providers.find(item => item.unreadable) ?? providers[0];
  const defaultRef = modelState?.chat.model;
  const defaultModel = modelState && libraryModel(modelState, "chat", defaultRef);
  const rejected = modelState && savedLibraryModel(modelState, "chat", defaultRef)?.accessDenied?.chat;
  const defaultProvider = providers.find(item => item.providerId === defaultRef?.providerId);
  const needsKey = defaultProvider && !defaultProvider.configured;
  const defaultDetail = !modelState ? t("ui.settings.modelConfigurationNotLoaded")
    : needsKey ? defaultProvider.displayName + " · " + t("models.availability.unconfigured")
    : rejected && defaultRef ? tf(rejected === "key" ? "models.access.keyLabel" : "models.access.deniedLabel", { model: defaultRef.modelId })
    : defaultModel?.name ?? (defaultRef ? tf("models.connectionUnavailable", { model: defaultRef.modelId })
      : t("ui.settings.noGlobalDefaultModelSavedYet"));
  const field = credentials.find(item => item.id === current.providerId);
  const clear = !!field && !!keyEdits[field.clear];
  const selectedGateway = gateways.find(item => item.id === current.providerId);
  const form = current.providerId === pendingId ? pending : selectedGateway ? gatewayForm(gatewayEdit(selectedGateway), gateways) : null;
  const blocked = !!pending && pendingId !== current.providerId;
  const features = field ? field.modes.map(mode => t(`models.mode.${mode}`)) : [t("models.mode.chat")];
  if (field?.webSearch) features.push(t("settings.providerSearch"));
  if (form && form.draft.protocol !== "messages") {
    if (form.draft.imageModelId) features.push(t("models.mode.image"));
    if (form.draft.embeddingModelId) features.push(t("models.mode.embedding"));
  }
  const edits = credentials.filter(item => item.key !== undefined || keyEdits[item.clear]);
  const invalidKeys = edits.filter(item => item.key === null);
  // The connection fields start empty until the desktop settings load, so an
  // edit counts against what was loaded, or against empty when nothing was.
  const loaded = settings ?? { outboundProxyUrl: "", openrouterSiteName: "", openrouterHttpReferer: "" };
  const connectionChanged = outboundProxyUrl !== loaded.outboundProxyUrl || openrouterSiteName !== loaded.openrouterSiteName || openrouterHttpReferer !== loaded.openrouterHttpReferer
    || webFakeIpDoh !== (settings?.webFakeIpDoh === true);
  const keysChanged = edits.length > 0 || !!pending || connectionChanged;
  // An explicit deletion needs neither plaintext nor a working key store.
  const deleteOnly = !connectionChanged && (!pending || pending.remove) && edits.every(item => keyEdits[item.clear]);
  const blockSubmit = isSaving || saving || !!checking || !settings || invalidKeys.length > 0 || (!!pending && !pending.change)
    || (!settings.encryptionAvailable && !deleteOnly);
  useSettingsDirty(keysChanged, isSaving);

  async function discardGateway() {
    if (!pending || !await confirm({
      title: t("settings.gateway.confirmDiscard"),
      description: tf("settings.gateway.discardHint", { name: pendingName }),
      action: t("settings.gateway.discard"),
      destructive: true,
    })) return;
    setGateway(null);
    // Unmount checks and catalog entries belonging to the discarded target.
    if (pendingId === current.providerId) selectProvider(providerCredentials[0].id);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = window.riaDesktop;
    if (!bridge || blockSubmit) return;
    // Changes to hidden providers are saved together. Name every deletion
    // before restarting the service, which also replaces other open forms.
    const deletions = edits.filter(item => keyEdits[item.clear]).map(item => item.displayName);
    const discardsOthers = Array.from(unsavedSections).some(section => section !== "services");
    const affected = pending && (pending.remove || pending.replacing) ? pending.saved : undefined;
    if ((affected || deletions.length || discardsOthers) && !await confirm({
      title: affected ? t(pending?.remove ? "settings.gateway.confirmRemove" : "settings.gateway.confirmReplace")
        : t(deletions.length ? "settings.confirmDeleteKeys" : "ui.settingsOverlay.discardTitle"),
      description: <span className="flex flex-col gap-2 wrap-anywhere">
        {affected && <>
          {tf(pending?.remove ? "settings.gateway.removed" : "settings.gateway.replaced", { name: affected.name })}
          <GatewayModels saved={affected} models={modelState} affected />
        </>}
        {deletions.length > 0 && <span>{tf("settings.deleteKeysWarning", { providers: formatList(deletions) })}</span>}
        {discardsOthers && <span>{t("settings.restartDiscardOthers")}</span>}
      </span>,
      action: t(!keysChanged && bridge.restartService ? "settings.restart" : "settings.saveAndRestart"),
      destructive: true,
    })) return;

    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (!keysChanged && bridge.restartService) {
        await bridge.restartService();
        setNotice(t("settings.notice.restarting"));
        return;
      }
      const keys: ProviderKeyInput = {};
      for (const { input, clear, key } of credentials) {
        keys[input] = key ?? "";
        keys[clear] = keyEdits[clear] ?? false;
      }
      const result = await bridge.saveSettings({
        ...keys,
        ...(pending && { gatewayChange: pending.change }),
        outboundProxyUrl,
        webFakeIpDoh,
        openrouterSiteName,
        openrouterHttpReferer,
      });
      setSettings(result.settings);
      setKeyEdits({});
      setGateway(null);
      setOutboundProxyUrl(result.settings.outboundProxyUrl);
      setWebFakeIpDoh(result.settings.webFakeIpDoh === true);
      setOpenrouterSiteName(result.settings.openrouterSiteName);
      setOpenrouterHttpReferer(result.settings.openrouterHttpReferer);
      setNotice(t(result.restarting ? "settings.notice.saving" : "settings.notice.unchanged"));
      setIsSaving(result.restarting);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : t("settings.error.save"));
      setIsSaving(false);
    }
  }

  const steps = settings ? [
    { done: hasAnyProviderKey(settings), known: true, label: t("settings.step.provider"), target: "service-keys", detail: t("ui.settings.configureAtLeastOneModelProvider") },
    { done: modelCount > 0, known: Boolean(modelState), label: t("settings.step.models"), target: null, anchor: "model-library", detail: modelState ? modelCount + t("ui.settings.modelsAdded") : t("ui.settings.modelConfigurationNotLoaded") },
    { done: !!defaultModel && !!defaultProvider?.configured, known: Boolean(modelState), label: t("settings.step.default"),
      target: needsKey ? "service-keys" : null, providerId: needsKey ? defaultProvider.providerId : null, anchor: "model-preferences", detail: defaultDetail },
  ] : [];

  return (
    <>
      <PageHeader level={2} title={t("ui.settings.apiKeys")} />

      {!windowDesktop && <p role="status" className="text-sm text-muted-foreground">{t("settings.error.desktopOnly")}</p>}
      <Reveal className="-mt-7">{error ? <Alert variant="destructive" className="mt-7"><AlertTitle>{t("settings.error.title")}</AlertTitle><AlertDescription>{localizeMessage(error)}</AlertDescription></Alert> : null}</Reveal>
      <Reveal className="-mt-7">{notice ? <Alert className="mt-7"><CheckCircle2 aria-hidden="true" className="size-4" /><AlertTitle>{t("settings.notice.title")}</AlertTitle><AlertDescription>{localizeMessage(notice)}</AlertDescription></Alert> : null}</Reveal>

      <div className="settings-panel flex flex-col">
          {settings && (
            <ol className="settings-readiness" aria-label={t("settings.readinessLabel")}>
              {steps.map((step, index) => {
                const content = <>
                  {step.done ? <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-success" /> : <span aria-hidden="true" className="settings-step-number">{step.known ? index + 1 : "—"}</span>}
                  <span className="min-w-0"><span className="block text-sm font-medium">{step.label}<span className="sr-only">{step.known ? step.done ? t("ui.settings.complete") : t("ui.settings.incomplete") : t("ui.settings.statusUnknown")}</span></span><span className="block truncate text-xs text-muted-foreground" title={step.detail}>{step.detail}</span></span>
                </>;
                return (
                  <li key={step.label} data-complete={step.known ? step.done : "unknown"}>
                    {step.target
                      ? <a href={`#${step.target}`} className="settings-readiness-link" onClick={event => {
                        event.preventDefault();
                        if (step.providerId) selectProvider(step.providerId);
                        scrollToPart(step.target!);
                      }}>{content}</a>
                      : <SettingsLink section="models" anchor={step.anchor} className="settings-readiness-link">{content}</SettingsLink>}
                  </li>
                );
              })}
            </ol>
          )}
          <SettingsSection id="service-keys" icon={KeyRound} title={t("settings.serviceTitle")} description={t("ui.settings.configureModelServiceKeysKeysAre")}>
              {windowDesktop && isLoading && !settings ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner aria-hidden="true" className="size-4" />{t("settings.loading")}</p> : (
                <form onSubmit={onSubmit}>
                <fieldset className="flex min-w-0 flex-col gap-5" disabled={isSaving}>
                  <FieldGroup className="gap-5">
                    <Field orientation="horizontal" className="settings-field">
                      <FieldContent>
                        <FieldTitle>{t("models.providerLabel")}</FieldTitle>
                        <FieldDescription>{formatList(features)}</FieldDescription>
                      </FieldContent>
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <div className="min-w-0 flex-1 basis-48">
                          <ProviderPicker providers={providers} value={current.providerId} onValueChange={selectProvider}
                            onAdd={settings?.encryptionAvailable && !pending ? () => {
                              setGateway(gatewayEdit());
                              selectProvider(newGatewayId);
                            } : undefined}
                            label={t("models.providerLabel")} disabled={isSaving} />
                        </div>
                        {current.configured && <Button variant="ghost" size="sm" disabled={form?.replacing || form?.remove}
                          onClick={() => openProvider("models", current.providerId)}>
                          {t("settings.viewModels")}<ChevronRight aria-hidden="true" />
                        </Button>}
                      </div>
                    </Field>
                    {(edits.length > 0 || pending) && <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {edits.map(item => <Button key={item.id} variant="secondary" size="sm" aria-pressed={item.id === field?.id}
                        className={keyEdits[item.clear] ? "text-destructive" : undefined} onClick={() => selectProvider(item.id)}>
                        {item.displayName} · {t(keyEdits[item.clear] ? "settings.pendingDelete" : "settings.pendingKey")}
                      </Button>)}
                      {pending && pendingId && <>
                        <Button variant="secondary" size="sm" aria-pressed={!blocked}
                          className="max-w-full" onClick={() => selectProvider(pendingId)}>
                          <span className="truncate">{pendingName}</span>
                          <span>· {t(pending.remove ? "settings.pendingDelete" : "settings.pendingKey")}</span>
                        </Button>
                        <Button variant="ghost" size="sm" onClick={discardGateway}>{t("settings.gateway.discard")}</Button>
                      </>}
                    </div>}
                    {invalidKeys.length > 0 && <p id="provider-key-error" role="alert" className="text-xs text-destructive">
                      {formatList(invalidKeys.map(item => item.displayName))} · {t("settings.invalidProviderKey")}
                    </p>}
                    {current.unreadable && <p role="alert" className="text-xs text-destructive">{t("settings.gateway.unreadableKey")}</p>}
                    {form && <>
                      {blocked && <FieldDescription>{t("settings.gateway.single")}</FieldDescription>}
                      <GatewayFields key={current.providerId} form={form} active={active} models={modelState}
                        locked={isSaving || blocked} encryptionAvailable={!!settings?.encryptionAvailable} busy={checking} setBusy={setChecking}
                        onChange={edit => setGateway(gatewayForm(edit, gateways).changed ? edit : null)} />
                    </>}
                    {field && <Field key={field.id} orientation="horizontal" className="settings-field" data-invalid={field.key === null} data-disabled={!settings?.encryptionAvailable || clear || !!checking}>
                      <FieldContent>
                        <FieldLabel htmlFor={`${field.id}-key`}>{field.displayName} API Key</FieldLabel>
                      </FieldContent>
                      <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <Input id={`${field.id}-key`} autoComplete="off" disabled={!settings?.encryptionAvailable || clear}
                          aria-invalid={field.key === null} aria-describedby={field.key === null ? "provider-key-error" : undefined}
                          type="password" value={keyEdits[field.input] ?? ""} placeholder={current.configured ? t("settings.keepKey") : "sk-…"}
                          onChange={event => setKeyEdits({ ...keyEdits, [field.input]: event.target.value })} />
                        {(current.configured || current.unreadable) && <label className="flex items-center gap-2 text-xs text-muted-foreground">
                          <input checked={clear} disabled={!!checking || !settings}
                            onChange={event => setKeyEdits({ ...keyEdits, [field.clear]: event.target.checked })} type="checkbox" />
                          {tf("settings.clearProviderKey", { provider: field.displayName })}
                        </label>}
                      </div>
                    </Field>}
                    {field && supportsDirectProbe(field.id) && <ProviderModeTests key={"tests-" + field.id} providerId={field.id} setBusy={setChecking}
                      draft={field.key === null ? undefined : { name: field.displayName, apiKey: field.key,
                        protocol: field.protocol, baseURL: modelProviders[field.id].baseURL }}
                      active={active && !clear && !isSaving && field.key !== null && !!(current.configured || field.key)} />}
                  </FieldGroup>
                  <details className="settings-disclosure">
                    <summary className="settings-disclosure-trigger">{t("ui.settings.connectionSiteOptions")}<span className="ml-auto text-xs text-muted-foreground">{t("ui.settings.proxyOpenRouter")}</span><ChevronDown aria-hidden="true" className="size-4" /></summary>
                    <FieldGroup className="gap-4 pt-4">
                      {[
                        { id: "outbound-proxy", label: t("settings.proxyLabel"), value: outboundProxyUrl, onChange: setOutboundProxyUrl, placeholder: t("settings.proxyPlaceholder") },
                        { id: "site-name", label: t("settings.siteNameLabel"), value: openrouterSiteName, onChange: setOpenrouterSiteName, placeholder: "RiA Desktop" },
                        { id: "http-referrer", label: "OpenRouter HTTP Referrer", value: openrouterHttpReferer, onChange: setOpenrouterHttpReferer, placeholder: t("settings.refererPlaceholder") },
                      ].map(field => <Field key={field.id} orientation="horizontal" className="settings-field"><FieldContent><FieldLabel htmlFor={field.id}>{field.label}</FieldLabel></FieldContent><Input className="min-w-0 flex-1" id={field.id} onChange={event => field.onChange(event.target.value)} placeholder={field.placeholder} value={field.value} /></Field>)}
                      <Field orientation="horizontal" className="settings-field settings-check-field">
                        <FieldContent><FieldLabel htmlFor="web-fake-ip-doh">{t("settings.webFakeIpDoh")}</FieldLabel><FieldDescription id="web-fake-ip-doh-hint">{t("settings.webFakeIpDohHint")}</FieldDescription></FieldContent>
                        <Checkbox id="web-fake-ip-doh" aria-describedby="web-fake-ip-doh-hint" checked={webFakeIpDoh} disabled={isSaving} onCheckedChange={checked => setWebFakeIpDoh(checked === true)} />
                      </Field>
                    </FieldGroup>
                  </details>
                  {!settings?.encryptionAvailable && <Alert variant="destructive"><AlertTitle>{t("settings.encryptionUnavailableTitle")}</AlertTitle><AlertDescription>{t("settings.encryptionUnavailableBody")}</AlertDescription></Alert>}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {pending && !pending.change && <FieldDescription className="text-xs">{t("settings.gateway.incomplete")}</FieldDescription>}
                    <Button disabled={blockSubmit} type="submit" size="sm">
                      {isSaving && <Spinner data-icon="inline-start" aria-hidden="true" />}
                      {t(!keysChanged && windowDesktop && window.riaDesktop?.restartService ? "settings.restart" : "settings.saveAndRestart")}
                    </Button>
                  </div>
                </fieldset>
                </form>
              )}
          </SettingsSection>

          <details className="settings-disclosure px-1">
            <summary className="settings-disclosure-trigger"><ShieldCheck aria-hidden="true" className="size-4" />{t("ui.settings.localSecurityRuntimeInformation")}<ChevronDown aria-hidden="true" className="ml-auto size-4" /></summary>
            <div className="grid gap-5 pb-2 pt-4">
              <section className="flex flex-col gap-2 text-xs text-muted-foreground" aria-label={t("settings.securityTitle")}><p>{t("settings.securityKey")}</p><p>{t("settings.securityNoPlaintext")}</p><p>{t("settings.securityLocalApi")}</p></section>
            </div>
          </details>
      </div>
    </>
  );
}
