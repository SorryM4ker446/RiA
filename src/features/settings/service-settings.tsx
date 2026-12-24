"use client";
import { useLocale } from "@/lib/locale/client";

import { t, localizeMessage } from "@/lib/locale";

import { FormEvent, useEffect, useState } from "react";
import { CheckCircle2, ChevronDown, ShieldCheck, KeyRound } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { PageHeader } from "@/components/layout/page-header";
import { Reveal } from "@/components/ui/reveal";
import { Status } from "@/components/ui/status";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { SettingsSection } from "@/features/settings/settings-section";
import { SettingsLink, useSettingsContext, useSettingsDirty } from "@/features/settings/settings-context";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { settingsRequest } from "@/features/settings/api-client";
import { libraryModel, type ModelPreferences } from "@/lib/models/preferences-schema";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";

/** Scrolls to a part of this section without writing a fragment into the page's address. */
function scrollToPart(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

/**
 * Provider keys and connection options. Models and their defaults are chosen
 * in the models section; the readiness list here only says how far that is.
 */
export function ServiceSettings() {
  useLocale();
  const windowDesktop = useDesktopRuntime();
  const { unsavedSections, saving } = useSettingsContext();
  const confirm = useConfirm();
  const [settings, setSettings] = useState<DesktopSettingsView | null>(null);
  const [modelState, setModelState] = useState<ModelPreferences | null>(null);
  const [openrouterApiKey, setOpenrouterApiKey] = useState("");
  const [deepseekApiKey, setDeepseekApiKey] = useState("");
  const [outboundProxyUrl, setOutboundProxyUrl] = useState("");
  const [webFakeIpDoh, setWebFakeIpDoh] = useState(false);
  const [openrouterSiteName, setOpenrouterSiteName] = useState("");
  const [openrouterHttpReferer, setOpenrouterHttpReferer] = useState("");
  const [clearOpenrouterApiKey, setClearOpenrouterApiKey] = useState(false);
  const [clearDeepseekApiKey, setClearDeepseekApiKey] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const bridge = window.riaDesktop;
    if (!bridge) return;

    Promise.all([
      bridge.getSettings(),
      // The readiness steps describe what is configured, and two of the three
      // live in model settings rather than in the desktop store. A failure here
      // must not block the section, so it is settled separately below.
      // Unknown readiness is shown as unknown rather than as a failure.
      settingsRequest<{ data: ModelPreferences }>("/api/models").catch(() => null),
    ])
      .then(([loadedSettings, models]) => {
        setSettings(loadedSettings);
        if (models?.data) setModelState(models.data);
        setOutboundProxyUrl(loadedSettings.outboundProxyUrl);
        setWebFakeIpDoh(loadedSettings.webFakeIpDoh === true);
        setOpenrouterSiteName(loadedSettings.openrouterSiteName);
        setOpenrouterHttpReferer(loadedSettings.openrouterHttpReferer);
        // The desktop shell reopens settings with `saved=1` after a restart, or
        // `welcome=1` on a first run. Each is said once: the flag leaves the
        // address as soon as it is read, so reopening settings later is quiet.
        const url = new URL(window.location.href);
        if (url.searchParams.get("saved") === "1") setNotice(t("settings.notice.saved"));
        else if (url.searchParams.get("restarted") === "1") setNotice(t("settings.notice.restarted"));
        else if (url.searchParams.get("welcome") === "1") setNotice(t("settings.notice.welcome"));
        if (url.searchParams.has("saved") || url.searchParams.has("restarted") || url.searchParams.has("welcome")) {
          url.searchParams.delete("saved");
          url.searchParams.delete("restarted");
          url.searchParams.delete("welcome");
          window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
        }
      })
      .catch((loadError) => setError(loadError instanceof Error ? loadError.message : t("settings.error.load")))
      .finally(() => setIsLoading(false));
  }, []);

  const modelCount = modelState?.library.length ?? 0;
  const hasDefaultModel = Boolean(modelState && libraryModel(modelState, "chat", modelState.chat.model));
  // The connection fields start empty until the desktop settings load, so an
  // edit counts against what was loaded, or against empty when nothing was.
  const loaded = settings ?? { outboundProxyUrl: "", openrouterSiteName: "", openrouterHttpReferer: "" };
  const keysChanged = Boolean(openrouterApiKey || deepseekApiKey || clearOpenrouterApiKey || clearDeepseekApiKey)
    || outboundProxyUrl !== loaded.outboundProxyUrl || openrouterSiteName !== loaded.openrouterSiteName || openrouterHttpReferer !== loaded.openrouterHttpReferer
    || webFakeIpDoh !== (settings?.webFakeIpDoh === true);
  useSettingsDirty(keysChanged, isSaving);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = window.riaDesktop;
    if (!bridge || !settings || isSaving || saving) return;
    // Both actions can replace the entire renderer, including hidden forms.
    if (Array.from(unsavedSections).some(section => section !== "services") && !await confirm({
      title: t("ui.settingsOverlay.discardTitle"),
      description: t("settings.restartDiscardOthers"),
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
      const result = await bridge.saveSettings({
        openrouterApiKey: clearOpenrouterApiKey ? "" : openrouterApiKey,
        deepseekApiKey: clearDeepseekApiKey ? "" : deepseekApiKey,
        clearOpenrouterApiKey,
        clearDeepseekApiKey,
        outboundProxyUrl,
        webFakeIpDoh,
        openrouterSiteName,
        openrouterHttpReferer,
      });
      setSettings(result.settings);
      setOpenrouterApiKey("");
      setDeepseekApiKey("");
      setClearOpenrouterApiKey(false);
      setClearDeepseekApiKey(false);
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
    { done: settings.hasOpenrouterApiKey || settings.hasDeepseekApiKey, known: true, label: t("settings.step.provider"), target: "service-keys", detail: t("ui.settings.configureAtLeastOneModelProvider") },
    { done: modelCount > 0, known: Boolean(modelState), label: t("settings.step.models"), target: null, anchor: "model-library", detail: modelState ? modelCount + t("ui.settings.modelsAdded") : t("ui.settings.modelConfigurationNotLoaded") },
    { done: hasDefaultModel, known: Boolean(modelState), label: t("settings.step.default"), target: null, anchor: "model-preferences", detail: hasDefaultModel ? libraryModel(modelState!, "chat", modelState!.chat.model)!.name : modelState ? t("ui.settings.noGlobalDefaultModelSavedYet") : t("ui.settings.modelConfigurationNotLoaded") },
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
                      ? <a href={`#${step.target}`} className="settings-readiness-link" onClick={event => { event.preventDefault(); scrollToPart(step.target!); }}>{content}</a>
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
                  <FieldGroup className="settings-fields gap-0">
                    {[
                      { id: "openrouter-key", label: "OpenRouter API Key", value: openrouterApiKey, onChange: setOpenrouterApiKey, configured: settings?.hasOpenrouterApiKey, clear: clearOpenrouterApiKey, onClear: setClearOpenrouterApiKey, clearLabel: t("settings.clearOpenrouter"), placeholder: "sk-or-v1-…", hint: t("ui.settings.chatImageAndVideoGeneration") },
                      { id: "deepseek-key", label: "DeepSeek API Key", value: deepseekApiKey, onChange: setDeepseekApiKey, configured: settings?.hasDeepseekApiKey, clear: clearDeepseekApiKey, onClear: setClearDeepseekApiKey, clearLabel: t("settings.clearDeepseek"), placeholder: t("settings.deepseekPlaceholder"), hint: t("ui.settings.chatOnly") },
                    ].map(field => (
                      <Field key={field.id} orientation="horizontal" className="settings-field" data-disabled={!settings?.encryptionAvailable || field.clear}>
                        <FieldContent><FieldLabel htmlFor={field.id}>{field.label}</FieldLabel><FieldDescription>{field.hint}</FieldDescription></FieldContent>
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <div className="flex items-center gap-3"><Input id={field.id} autoComplete="off" disabled={!settings?.encryptionAvailable || field.clear} onChange={event => field.onChange(event.target.value)} placeholder={field.placeholder} type="password" value={field.value} /><Status tone={field.configured ? "success" : "neutral"}>{field.configured ? t("settings.configured") : t("settings.notConfigured")}</Status></div>
                          {field.configured && <label className="flex items-center gap-2 text-xs text-muted-foreground"><input checked={field.clear} onChange={event => field.onClear(event.target.checked)} type="checkbox" />{field.clearLabel}</label>}
                        </div>
                      </Field>
                    ))}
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
                  <div className="flex justify-end">
                    <Button disabled={isSaving || saving || !settings || (keysChanged && !settings.encryptionAvailable)} type="submit" size="sm">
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
