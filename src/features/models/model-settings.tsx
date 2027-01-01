"use client";
import { useLocale } from "@/lib/locale/client";

import { formatDateTime, t, tf, localizeMessage } from "@/lib/locale";

import { canBrowseCatalog, isGatewayId, modelProviders, type ProviderId } from "../../../electron/model-providers";
import { isModelSelectable, modelChoiceLabels, needsModelId } from "./model-label";
import { ProviderPicker } from "@/features/settings/provider-picker";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";
import { PageHeader } from "@/components/layout/page-header";
import { ToolbarSearch } from "@/components/layout/page-toolbar";
import { Reveal } from "@/components/ui/reveal";
import { Info, MoreHorizontal, ShieldCheck, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Status } from "@/components/ui/status";
import { useToast } from "@/components/ui/toast";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { CatalogResults, ImageModelNotice, chatCapabilityLabels } from "@/features/models/catalog-results";
import { ContextSettings } from "@/features/models/context-settings";
import { RefreshButton } from "@/components/ui/refresh-button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { preferenceChanges, refreshPreferences } from "@/lib/models/preference-edits";
import { savePreferences, settingsRequest, jsonRequest } from "@/features/settings/api-client";
import { callLimitRanges, isModelModeAvailable, libraryModes, modelModes, modelRefKey, type ModelLibraryItem, type ModelPreferences, type ModelRef, type GenerationMode, type LibraryMode } from "@/lib/models/preferences-schema";
import type { LibraryAvailability, ModelAvailability } from "@/lib/models/availability";
import type { CatalogModel } from "@/lib/models/providers/types";
import { useSettingsContext, useSettingsDirty, useSettingsProvider } from "@/features/settings/settings-context";
import { announceModelPreferencesChanged, onCatalogRefresh, onModelPreferencesChanged, type CatalogRefresh, type CatalogResponse } from "@/features/models/preference-events";
import { animateRemoval, removalKey } from "@/lib/ui/removal";
import type { CatalogState } from "@/lib/models/catalog";
type ProviderSummary = { providerId: ProviderId; displayName: string; configured: boolean; modes?: readonly LibraryMode[] };
const modeNames = (): Record<LibraryMode, string> => ({ chat: t("models.mode.chat"), image: t("models.mode.image"), embedding: t("models.mode.embedding") });
// Radix reserves the empty string for "no selection" and throws if an item
// declares it, so "not configured" needs a value that cannot collide with a
// real selection. Selections carry a provider prefix, so this cannot collide
// with one either.
const UNSET = "__unset__";
const toSelectValue = (ref: ModelRef | null) => (ref ? modelRefKey(ref) : UNSET);
// The background limits are edited with the other rules for tasks, under Automation & notifications.
const callLimitLabels = {
  maxConcurrent: "ui.models.maximumConcurrentCalls",
  compactionCallsPerTurn: "ui.models.compactionCallsPerTurn",
  imageRequestsPerMinute: "ui.models.imageRequestsPerMinute",
} as const;
type CallLimitKey = keyof typeof callLimitLabels;
const callLimitKeys = Object.keys(callLimitLabels) as CallLimitKey[];
/** The call limits the server would refuse, found before saving so each can be pointed out where it is typed. */
function callLimitProblems(limits: ModelPreferences["callLimits"]) {
  const problems = new Set<CallLimitKey | "timeZone">();
  for (const key of callLimitKeys) {
    const range = callLimitRanges[key], value = limits[key];
    if (value === null && !range.integer) continue;
    if (value === null || !Number.isFinite(value) || value < range.min || value > range.max || (range.integer && !Number.isInteger(value))) problems.add(key);
  }
  try {
    if (!limits.timeZone || limits.timeZone.length > 100) throw new RangeError(limits.timeZone);
    new Intl.DateTimeFormat("en", { timeZone: limits.timeZone });
  } catch { problems.add("timeZone"); }
  return problems;
}
const fromSelectValue = (value: string): ModelRef | null => {
  if (value === UNSET) return null;
  const [providerId, ...rest] = value.split(":");
  return rest.length ? { providerId: providerId as ModelRef["providerId"], modelId: rest.join(":") } : null;
};

function modelChoices(library: ModelLibraryItem[], mode: LibraryMode) {
  const label = modelChoiceLabels(library, mode);
  return library.filter(item => item.modes.includes(mode)).map(item => ({
    key: modelRefKey(item), label: label(item),
    disabled: !isModelSelectable(item, mode),
  }));
}

function ModelSettingSelect({ choices, value, label, empty, paired, disabled, onChange }: {
  choices: ReturnType<typeof modelChoices>; value: ModelRef | null; label: string; empty: string; paired?: boolean;
  disabled: boolean; onChange: (next: ModelRef | null) => void;
}) {
  const selected = toSelectValue(value);
  const choice = choices.find(item => item.key === selected);
  const missing = value && !choice ? tf("models.removedPrefix", { value: value.modelId }) : undefined;
  return <Select disabled={disabled} onValueChange={id => onChange(fromSelectValue(id))} value={selected}>
    <SelectTrigger aria-label={label} title={choice?.label ?? missing ?? empty}
      className={paired ? "min-w-0 flex-1 basis-48" : "w-[15.5rem] max-w-full"}>
      <SelectValue className="line-clamp-2 whitespace-normal wrap-anywhere" />
    </SelectTrigger>
    <SelectContent>
      <SelectGroup>
        <SelectItem value={UNSET}>{empty}</SelectItem>
        {missing && <SelectItem value={selected} disabled>{missing}</SelectItem>}
        {choices.map(item => <SelectItem key={item.key} value={item.key} disabled={item.disabled}>
          <span className="whitespace-normal wrap-anywhere">{item.label}</span>
        </SelectItem>)}
      </SelectGroup>
    </SelectContent>
  </Select>;
}

/** The model library, the official catalogs, and the defaults and limits every call follows. */
function LibraryCapabilities({ item }: { item: ModelLibraryItem }) {
  const labels = item.modes.map(mode => isModelModeAvailable(item, mode)
    ? modeNames()[mode] : tf("models.badge.inactiveMode", { mode: modeNames()[mode] }));
  const chat = isModelModeAvailable(item, "chat");
  const image = isModelModeAvailable(item, "image");
  if (chat) labels.push(...chatCapabilityLabels(item));
  if (image) labels.push(tf("models.badge.imageEndpoint", { status: item.endpointImageInput === null
    ? t("models.badge.endpointUnverified") : t(item.endpointImageInput ? "models.badge.endpointCompatible" : "models.badge.endpointIncompatible") }));
  return <>
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      {labels.join(" · ")}
      {chat && item.providerSearch && <Status tone="warning">{t("models.badge.providerSearch")}</Status>}
    </p>
    {image && <ImageModelNotice model={item} />}
  </>;
}

export function ModelSettings({ active = true }: { active?: boolean }) {
  useLocale();
  const toast = useToast();
  const confirm = useConfirm();
  const visible = useRef(active);
  useLayoutEffect(() => { visible.current = active; }, [active]);
  const [form, setForm] = useState<{ base: ModelPreferences; draft: ModelPreferences } | null>(null);
  const settings = form?.draft;
  const setSettings = (draft: ModelPreferences) => setForm(current => current && { ...current, draft });
  const desktop = useDesktopRuntime();
  // The catalog is browsed one provider at a time. Two entries with the same
  // model id are different models, so mixing them into one list would hide
  // which one the add button would add.
  const [catalogProvider, setCatalogProvider, openProvider] = useSettingsProvider("models");
  const [catalogs, setCatalogs] = useState<Record<string, Partial<Record<LibraryMode, CatalogState>>>>({});
  const [filter, setFilter] = useState<{ provider?: string; mode: LibraryMode; query: string }>({ mode: "chat", query: "" });
  const [availability, setAvailability] = useState<LibraryAvailability>({});
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const { saving } = useSettingsContext();
  const [running, setBusy] = useState(false), [error, setError] = useState("");
  // Models being added or removed. Only their own button or row waits: the rest of the page stays as
  // it is, so a library change does not dim and undim every control on it.
  const [pendingModels, setPendingModels] = useState<ReadonlySet<string>>(() => new Set());
  // A service restart invalidates requests to this catalog. Our own pending
  // library writes may still queue changes to other models.
  const busy = running || (saving && !pendingModels.size);
  const pendingKeys = useRef(new Set<string>());
  const libraryWrites = useRef<Promise<void>>(Promise.resolve());
  const load = useCallback(() => {
    const read = libraryWrites.current.then(async () => {
      const preferences = await settingsRequest<{ data: ModelPreferences; availability: LibraryAvailability; providers: ProviderSummary[] }>("/api/models");
      setForm(current => current ? refreshPreferences(current.base, current.draft, preferences.data)
        : { base: preferences.data, draft: preferences.data });
      setAvailability(preferences.availability ?? {});
      setProviders(preferences.providers ?? []);
    });
    libraryWrites.current = read.catch(cause => setError(cause instanceof Error ? cause.message : t("models.error.load")));
    return libraryWrites.current;
  }, []);
  const latestCatalog = useRef(new Map<string, { shared?: CatalogRefresh }>());
  const loadCatalog = useCallback(async (providerId: ProviderId, mode: LibraryMode, source: "browse" | "manual" | CatalogRefresh = "browse") => {
    const key = providerId + ":" + mode;
    const pending = latestCatalog.current.get(key);
    if (pending && source === "browse") return;
    const force = source === "manual";
    const shared = typeof source === "object" ? source : pending?.shared;
    const token = { shared };
    latestCatalog.current.set(key, token);
    const current = () => latestCatalog.current.get(key) === token && !shared?.signal.aborted;
    let catalog: CatalogState;
    try {
      const suffix = force ? "" : `?providerId=${encodeURIComponent(providerId)}&mode=${mode}`;
      const response = await (shared?.request ?? settingsRequest<CatalogResponse>(`/api/models/catalog${suffix}`, force ? jsonRequest("POST", { providerId, mode }) : undefined));
      if (!current()) return;
      const result = response.catalogs[providerId]?.[mode];
      if (!result) throw new Error(t("models.error.loadCatalog"));
      catalog = result;
    } catch (cause) {
      if (!current()) return;
      if (force) throw cause;
      const error = cause instanceof Error ? cause.message : t("models.error.loadCatalog");
      const failed: CatalogState = { providerId, mode, error, source: "empty", stale: false, failure: null, skipped: 0, models: [], fetchedAt: null };
      setCatalogs(previous => previous[providerId]?.[mode] ? previous
        : { ...previous, [providerId]: { ...previous[providerId], [mode]: failed } });
      return;
    } finally {
      if (latestCatalog.current.get(key) === token) latestCatalog.current.delete(key);
    }
    // A shared response may contain several modes. Each has its own request
    // order; a newer result for another mode must survive this one.
    setCatalogs(previous => ({ ...previous, [providerId]: { ...previous[providerId], [mode]: catalog } }));
    // The restart already announces its batch to every preferences reader.
    if (!shared && catalog.libraryChanged) {
      announceModelPreferencesChanged();
      await libraryWrites.current; // Our own listener queued the preferences read.
    } else if (!shared && (force || catalog.source === "live" || catalog.failure)) await load();
    return catalog;
  }, [load]);
  const selected = providers.find(provider => provider.providerId === catalogProvider)
    ?? providers.find(provider => provider.configured) ?? providers[0];
  const activeProvider = selected?.providerId;
  const definition = isGatewayId(activeProvider) ? selected : modelProviders[activeProvider];
  const canBrowse = selected && canBrowseCatalog(activeProvider, selected.configured);
  const modes: readonly LibraryMode[] = definition?.modes ?? libraryModes;
  const catalogMode = filter.provider === activeProvider && modes.includes(filter.mode) ? filter.mode : modes[0];
  const query = filter.provider === activeProvider ? filter.query : "";
  const activeCatalog = activeProvider ? catalogs[activeProvider]?.[catalogMode] : undefined;
  useEffect(() => {
    void load();
    return onModelPreferencesChanged(load);
  }, [load]);
  useEffect(() => {
    const requests = latestCatalog.current;
    const unsubscribe = onCatalogRefresh(refresh => {
      for (const mode of refresh.modes) void loadCatalog(refresh.providerId, mode, refresh);
    });
    return () => {
      unsubscribe();
      for (const [key, request] of requests) if (request.shared) requests.delete(key);
    };
  }, [loadCatalog]);
  // The provider list arrives with the preferences, so the first provider is
  // only known after that load; until then there is nothing to fetch.
  useEffect(() => {
    if (!canBrowse || activeCatalog) return;
    void loadCatalog(activeProvider, catalogMode);
  }, [activeProvider, canBrowse, activeCatalog, catalogMode, loadCatalog]);
  async function addFromCatalog(item: CatalogModel) {
    const key = modelRefKey(item);
    const result = await settingsRequest<{ data: ModelLibraryItem; alreadyAdded: boolean; defaulted: GenerationMode[] }>("/api/models/library", jsonRequest("POST", { action: "add", model: { providerId: item.providerId, modelId: item.modelId } }));
    // The server may also have made it the default for modes that had none. Both
    // the form and its saved copy take that in, so it does not read as an unsaved edit.
    const ref: ModelRef = { providerId: result.data.providerId, modelId: result.data.modelId };
    const merge = (current: ModelPreferences) => ({
      ...current, ...Object.fromEntries(result.defaulted.map(mode => [mode, { ...current[mode], model: ref }])),
      library: [...current.library.filter(model => modelRefKey(model) !== key), result.data],
      legacyCandidates: current.legacyCandidates.filter(candidate => modelRefKey(candidate.ref) !== key),
    });
    setForm(current => current && refreshPreferences(current.base, current.draft, merge(current.base), { defaulted: result.defaulted }));
    announceModelPreferencesChanged();
    toast(result.alreadyAdded ? tf("models.notice.addedBefore", { modelId: item.modelId })
      : result.defaulted.length ? tf("models.notice.addedAsDefault", { modelId: item.modelId }) : tf("models.notice.added", { modelId: item.modelId }));
  }
  async function run(operation: () => Promise<void>) { setBusy(true); setError(""); try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : t("models.error.act")); } finally { setBusy(false); } }
  /** One model's library change: its own control waits, and a failure leaves the list as it was shown. */
  async function changeLibrary(key: string, operation: () => Promise<void>) {
    if (busy || pendingKeys.current.has(key)) return;
    pendingKeys.current.add(key);
    setPendingModels(new Set(pendingKeys.current));
    setError("");
    // Removals return the entire library. Apply each response in write order,
    // including the removal animation, so an older snapshot cannot undo a later add.
    const write = libraryWrites.current.then(operation);
    libraryWrites.current = write.catch(() => {});
    try { await write; } catch (cause) {
      const message = cause instanceof Error ? cause.message : t("models.error.act");
      if (visible.current) setError(message);
      else toast({ title: localizeMessage(message), tone: "error" });
    }
    finally {
      pendingKeys.current.delete(key);
      setPendingModels(new Set(pendingKeys.current));
    }
  }
  /** A removal's result taken in without dropping edits in progress or another change that finished meanwhile. */
  function takeRemoval(latest: ModelPreferences, { providerId, modelId }: ModelRef) {
    setForm(current => current && refreshPreferences(current.base, current.draft, latest, { removed: { providerId, modelId } }));
    announceModelPreferencesChanged();
  }
  function changeMode(mode: GenerationMode, field: "model" | "fallback", value: ModelRef | null) { if (settings) setSettings({ ...settings, [mode]: { ...settings[mode], [field]: value } }); }
  function changeRate(id: string, key: "inputPerMillion" | "outputPerMillion" | "perRequest" | "cacheReadPerMillion" | "cacheWritePerMillion", value: string) { if (settings) setSettings({ ...settings, rates: { ...settings.rates, [id]: { ...(settings.rates[id] ?? { inputPerMillion: null, outputPerMillion: null, perRequest: null }), [key]: value === "" ? null : Number(value) } } }); }
  // Rates are keyed by provider and model, so the two entries for the same
  // underlying model reached through different providers are edited separately.
  const rateModels = useMemo(() => {
    if (!settings) return [];
    const refs: ModelRef[] = [...modelModes.flatMap(mode => [settings[mode].model, settings[mode].fallback]).filter((ref): ref is ModelRef => Boolean(ref))];
    if (settings.embedding) refs.push(settings.embedding);
    if (settings.auxiliary) refs.push(settings.auxiliary);
    return [...new Set(refs.map(ref => modelRefKey(ref)))];
  }, [settings]);
  const filteredModels = useMemo(() => (activeCatalog?.models ?? []).filter(item => `${item.modelId} ${item.name} ${item.description}`.toLowerCase().includes(query.toLowerCase())), [activeCatalog, query]);
  const added = useMemo(() => new Set(settings?.library.filter(item => item.modes.includes(catalogMode)).map(item => modelRefKey(item)) ?? []), [settings, catalogMode]);
  async function save() {
    if (!form) return;
    const write = libraryWrites.current.then(async () => {
      const { data } = await savePreferences(form.base, form.draft);
      setForm({ base: data, draft: data });
      announceModelPreferencesChanged();
      toast(t("models.notice.preferencesSaved"));
    });
    libraryWrites.current = write.catch(() => {});
    await write;
  }
  const dirty = !!form && preferenceChanges(form.base, form.draft).length > 0;
  // Keep this queue and its draft alive when the user visits another panel.
  // Restart and close must wait for all writes, including a queued removal.
  useSettingsDirty(dirty, pendingModels.size > 0 || (running && dirty));
  const choices = {
    chat: modelChoices(settings?.library ?? [], "chat"),
    image: modelChoices(settings?.library ?? [], "image"),
    embedding: modelChoices(settings?.library ?? [], "embedding"),
  };
  const providersById = new Map(providers.map(provider => [provider.providerId, provider]));
  async function verify(item: ModelLibraryItem, mode: LibraryMode) {
    const { providerId, modelId } = item;
    const label = modeNames()[mode];
    const provider = providersById.get(providerId)?.displayName ?? providerId;
    const approved = await confirm({
      title: tf("models.access.verifyTitle", { mode: label }), action: t("models.access.verifyAction"),
      description: tf("models.access.verifyDetails", { provider, model: modelId })
        + (mode === "embedding" ? " " + t("models.access.verifyEmbedding") : ""),
    });
    if (!approved || !visible.current) return;
    await changeLibrary(modelRefKey(item), async () => {
      try {
        await settingsRequest("/api/models/verify", jsonRequest("POST", { model: { providerId, modelId }, mode }));
        toast(tf("models.access.verified", { model: modelId, mode: label }));
      } finally { announceModelPreferencesChanged(); }
    });
  }
  // Written out rather than interpolated: the locale table is typed by key, and
  // a computed string would quietly fall out of that check.
  const availabilityLabels: Record<ModelAvailability["state"], () => string> = {
    ready: () => t("models.availability.ready"),
    denied: () => t("models.access.deniedStatus"),
    notChecked: () => t("models.availability.notChecked"),
    unconfigured: () => t("models.availability.unconfigured"),
    catalogUnavailable: () => t("models.availability.catalogUnavailable"),
    notInCatalog: () => t("models.availability.notInCatalog"),
  };
  function availabilityLabel(item: ModelLibraryItem) {
    const status = availability[modelRefKey(item)];
    const modes = item.modes.filter(mode => !item.unavailableModes?.includes(mode));
    if (providersById.get(item.providerId)?.configured === false) return <Status tone="warning">{availabilityLabels.unconfigured()}</Status>;
    if (modes.some(mode => item.accessDenied?.[mode] === "key")) return <Status tone="danger">{t("models.access.keyStatus")}</Status>;
    if (!status?.byMode && !item.accessDenied) return status && status.state !== "ready" && modes.length
      ? <Status className="max-w-full whitespace-normal wrap-anywhere" tone="warning">{availabilityLabels[status.state]()}</Status> : null;
    return modes.map(mode => {
      const state = item.accessDenied?.[mode] ? "denied" : status?.byMode?.[mode];
      if (!state || state === "ready") return null;
      const label = availabilityLabels[state]();
      return <Status key={mode} className="max-w-full whitespace-normal wrap-anywhere" tone={state === "denied" ? "danger" : "warning"}>
        {modes.length > 1 ? tf("models.access.modeStatus", { mode: modeNames()[mode], status: label }) : label}
      </Status>;
    });
  }
  function verificationModes(item: ModelLibraryItem) {
    if (!providersById.get(item.providerId)?.configured) return [];
    return item.modes.filter(mode => !item.unavailableModes?.includes(mode));
  }

  const limitProblems = settings ? callLimitProblems(settings.callLimits) : new Set<CallLimitKey | "timeZone">();
  return <>
    <PageHeader level={2} title={t("ui.settingsOverlay.models")} description={t("ui.settingsOverlay.modelsDescription")} />
    <Reveal className="-mt-7">{error ? <p role="alert" className="mt-7 rounded-lg bg-destructive/5 p-3 text-sm text-destructive shadow-hairline">{localizeMessage(error)}</p> : null}</Reveal>
    {settings && <>
      <section id="model-library" className="models-section page-section flex flex-col gap-4" aria-label={t("models.libraryLabel")}><div className="flex items-baseline gap-2"><h2 className="text-base font-semibold tracking-title">{t("models.libraryTitle")}</h2><span className="text-xs text-muted-foreground">{settings.library.length}</span></div>
        {settings.library.length ? <ul className="item-list models-library-list" style={{ "--cols": "minmax(0, 1fr) 3.5rem" } as React.CSSProperties}>{settings.library.map(item => <li key={modelRefKey(item)} {...removalKey(`model:${modelRefKey(item)}`)} className="item-row data-row catalog-library-row min-w-0">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h3 className="break-all text-sm font-medium tracking-label">{item.name}</h3>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              {needsModelId(item) && <span className="break-all font-mono">{item.modelId} ·</span>}
              <span className="wrap-anywhere">{providersById.get(item.providerId)?.displayName ?? item.providerId}</span>
              {availabilityLabel(item)}
            </p>
            <LibraryCapabilities item={item} />
            {(item.accessDenied || availability[modelRefKey(item)]?.state === "notInCatalog") && <div className="mt-1 flex flex-wrap gap-2">
              {verificationModes(item).filter(mode => item.accessDenied?.[mode] || !item.accessDenied).map(mode =>
                <Button key={mode} size="sm" variant="outline" disabled={busy || pendingModels.has(modelRefKey(item))}
                  onClick={() => void verify(item, mode)}>{tf("models.access.verify", { mode: modeNames()[mode] })}</Button>)}
              {desktop && <Button size="sm" variant="ghost" onClick={() => openProvider("services", item.providerId)}>{t("models.access.updateKey")}</Button>}
            </div>}
          </div>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" className="item-row-action col-end" disabled={busy || pendingModels.has(modelRefKey(item))} aria-busy={pendingModels.has(modelRefKey(item)) || undefined} aria-label={tf("ui.assistants.moreActionsFor", { v0: item.name })}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {!!verificationModes(item).length && <><DropdownMenuGroup>{verificationModes(item).map(mode =>
                <DropdownMenuItem key={mode} onSelect={() => void verify(item, mode)}>
                  <ShieldCheck aria-hidden="true" />{tf("models.access.verify", { mode: modeNames()[mode] })}
                </DropdownMenuItem>)}</DropdownMenuGroup><DropdownMenuSeparator /></>}
              <DropdownMenuGroup>
              <DropdownMenuItem variant="destructive" onSelect={() => void changeLibrary(modelRefKey(item), async () => { const result = await settingsRequest<{ data: ModelPreferences }>("/api/models/library", jsonRequest("POST", { action: "remove", model: { providerId: item.providerId, modelId: item.modelId } })); await animateRemoval(`model:${modelRefKey(item)}`, () => takeRemoval(result.data, item)); toast(tf("models.removedFromLibrary", { modelId: item.modelId })); })}><Trash2 aria-hidden="true" />{t("models.remove")}</DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu></li>)}</ul> : <p className="empty-state models-library-empty">{t("models.libraryEmpty")}</p>}
      </section>
      <section id="model-catalog" className="models-section page-section flex flex-col gap-5" aria-label={t("models.catalogLabel")}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold tracking-title">{t("models.catalogTitle")}</h2>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="w-60 max-w-full"><ProviderPicker providers={providers} value={activeProvider ?? ""} onValueChange={setCatalogProvider} label={t("models.providerTabsLabel")} disabled={busy} /></div>
            <RefreshButton iconOnly disabled={busy || !canBrowse || !activeCatalog} onClick={() => void run(async () => {
              const result = await loadCatalog(activeProvider, catalogMode, "manual");
              if (result?.source === "live") toast(t("models.notice.catalogRefreshed"));
            })} label={t("models.refreshCatalog")} />
          </div>
        </div>
        {selected && <Tabs value={catalogMode} onValueChange={value => setFilter({ provider: activeProvider, mode: value as LibraryMode, query: "" })} className="flex flex-col gap-5">
          <TabsList aria-label={t("models.modeTabsLabel")}>{modes.map(mode => <TabsTrigger key={mode} value={mode}>{modeNames()[mode]}</TabsTrigger>)}</TabsList>
          {modes.map(mode => <TabsContent key={mode} value={mode} className="flex flex-col gap-4">{mode === catalogMode ? <>
            {!selected.configured && <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <p>{canBrowse ? tf("models.providerKeyMissing", { provider: selected.displayName })
                : tf("models.catalogKeyMissing", { provider: selected.displayName, mode: modeNames()[mode] })}</p>
              {desktop && <Button size="sm" variant="outline" onClick={() => openProvider("services", activeProvider)}>{t("ui.settings.apiKeys")}</Button>}
            </div>}
            {canBrowse && <>
              <ToolbarSearch aria-label={t("models.searchLabel")} placeholder={t("models.searchPlaceholder")} value={query} onChange={event => setFilter({ provider: activeProvider, mode: catalogMode, query: event.target.value })} />
              {activeCatalog?.error && <p role="status" className="text-sm text-warning">{activeCatalog.stale ? t("models.notice.catalogStale") : t("models.notice.catalogUnavailable")} {activeCatalog.error}</p>}
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">{`${activeCatalog?.models.length ?? 0} ${t("models.catalog.countUnit")}${activeCatalog?.fetchedAt ? ` ${t("models.divider")} ${t("models.catalog.updatedAt")} ${formatDateTime(activeCatalog.fetchedAt)}` : ""}${activeCatalog?.stale ? ` ${t("models.divider")} ${t("models.catalog.cachedData")}` : ""}`}
                {!activeCatalog?.error && (activeCatalog?.skipped ?? 0) > 0 && <span role="img" className="inline-flex" aria-label={tf("models.notice.catalogSkipped", { count: activeCatalog!.skipped })} title={tf("models.notice.catalogSkipped", { count: activeCatalog!.skipped })}><Info aria-hidden="true" className="size-3.5" /></span>}</p>
              {(!activeCatalog?.error || activeCatalog.models.length > 0) && <CatalogResults key={`${activeProvider}:${catalogMode}`} models={filteredModels} added={added} busy={busy} pending={pendingModels} loading={Boolean(activeProvider) && !activeCatalog} onAdd={item => void changeLibrary(modelRefKey(item), () => addFromCatalog(item))} />}
            </>}
          </> : null}</TabsContent>)}
        </Tabs>}
      </section>
      <section id="model-preferences" className="models-section page-section flex flex-col gap-5" aria-label={t("models.preferencesLabel")}>
        <div className="flex flex-col gap-2"><h2 className="text-base font-semibold tracking-title">{t("ui.models.defaultsCallSettings")}</h2><p className="text-sm text-muted-foreground">{t("ui.models.chooseDefaultAndFallbackModelsFor")}</p></div>
        {/* One setting per row: what it is on the left, its control on the right. */}
        <div className="setting-rows">
          <div className="setting-row"><span className="setting-row-label">{t("models.defaultModeLabel")}</span>
            <Select disabled={busy} onValueChange={value => setSettings({ ...settings, defaultMode: value as GenerationMode })} value={settings.defaultMode}>
              <SelectTrigger aria-label={t("models.defaultModeLabel")} className="w-44"><SelectValue /></SelectTrigger>
              <SelectContent>{modelModes.map(mode => <SelectItem key={mode} value={mode}>{modeNames()[mode]}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {modelModes.map(mode => <div role="group" aria-label={modeNames()[mode]} key={mode} className="setting-row">
            <span className="setting-row-label">{modeNames()[mode]}<span className="setting-row-hint">{t("models.defaultModelLabel")} / {t("models.fallbackModelLabel")}</span></span>
            <div className="flex w-full max-w-[31.5rem] flex-wrap gap-2">
              {(["model", "fallback"] as const).map(field => <ModelSettingSelect key={field} paired choices={choices[mode]}
                label={modeNames()[mode] + t(field === "model" ? "models.defaultModelShort" : "models.fallbackModelShort")}
                empty={t(field === "fallback" ? "models.disableFallback" : "models.notSet")} value={settings[mode][field]}
                disabled={busy} onChange={value => changeMode(mode, field, value)} />)}
            </div>
          </div>)}
          <div className="setting-row"><span className="setting-row-label">{t("models.auxiliaryModelLabel")}<span className="setting-row-hint">{t("models.auxiliaryModelHint")}</span></span>
            <ModelSettingSelect label={t("models.auxiliaryModelLabel")} empty={t("models.auxiliaryFollowsChat")} choices={choices.chat}
              disabled={busy} value={settings.auxiliary ?? null} onChange={auxiliary => setSettings({ ...settings, auxiliary })} />
          </div>
          <div className="setting-row"><span className="setting-row-label">{t("models.embeddingModelLabel")}<span className="setting-row-hint">{t("models.embeddingModelHint")}</span></span>
            <ModelSettingSelect label={t("models.embeddingModelLabel")} empty={t("models.disableEmbedding")} choices={choices.embedding}
              disabled={busy} value={settings.embedding} onChange={embedding => setSettings({ ...settings, embedding })} />
          </div>
          <div className="setting-row"><label className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
              <input checked={settings.thinking.enabled} disabled={busy} onChange={event => setSettings({ ...settings, thinking: { ...settings.thinking, enabled: event.target.checked } })} type="checkbox" />
              <span className="flex flex-col">{t("models.thinkingEnabled")}<span className="setting-row-hint">{t("models.thinkingDescription")}</span></span>
            </label>
            <Select disabled={busy || !settings.thinking.enabled} onValueChange={value => setSettings({ ...settings, thinking: { ...settings.thinking, effort: value === UNSET ? null : (value as "low" | "high" | "max") } })} value={settings.thinking.effort ?? UNSET}>
              <SelectTrigger aria-label={t("models.thinkingEffortLabel")} className="w-44"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={UNSET}>{t("models.thinkingEffortDefault")}</SelectItem>
                <SelectItem value="low">{t("models.thinkingEffort.low")}</SelectItem>
                <SelectItem value="high">{t("models.thinkingEffort.high")}</SelectItem>
                <SelectItem value="max">{t("models.thinkingEffort.max")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <ContextSettings settings={settings} busy={busy} onChange={setSettings} />
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 text-sm font-medium">{t("ui.models.modelCallLimits")}</legend>
          <p className="text-xs text-muted-foreground">{t("ui.models.backgroundCallsAreScheduledReviews")}</p>
          <div className="setting-rows">
            {callLimitKeys.map(key => {
              const range = callLimitRanges[key], value = settings.callLimits[key], invalid = limitProblems.has(key);
              const bounds = { min: range.min.toLocaleString("en-US"), max: range.max.toLocaleString("en-US") };
              const hint = key === "imageRequestsPerMinute" ? "ui.models.imageRequestsPerMinuteHint" : "ui.models.limitRangeInteger";
              return <Field key={key} orientation="horizontal" className="setting-row" data-invalid={invalid || undefined}>
                <span className="setting-row-label"><FieldLabel htmlFor={`call-limit-${key}`}>{t(callLimitLabels[key])}</FieldLabel>
                {invalid
                  ? <FieldError id={`call-limit-${key}-hint`} className="text-xs">{tf(range.integer ? "ui.models.limitInvalidInteger" : "ui.models.limitInvalidUsd", bounds)}</FieldError>
                  : <FieldDescription id={`call-limit-${key}-hint`} className="setting-row-hint">{tf(hint, bounds)}</FieldDescription>}</span>
                <Input id={`call-limit-${key}`} className="w-44" aria-describedby={`call-limit-${key}-hint`} aria-invalid={invalid || undefined} type="number" inputMode={range.integer ? "numeric" : "decimal"} min={range.min} max={range.max} step={range.integer ? 1 : "any"} value={value === null || Number.isNaN(value) ? "" : value} disabled={busy}
                  onChange={event => setSettings({ ...settings, callLimits: { ...settings.callLimits, [key]: event.target.value === "" ? (range.integer ? Number.NaN : null) : Number(event.target.value) } })} />
              </Field>;
            })}
            <Field orientation="horizontal" className="setting-row" data-invalid={limitProblems.has("timeZone") || undefined}>
              <span className="setting-row-label"><FieldLabel htmlFor="call-limit-timeZone">{t("ui.models.budgetTimeZone")}</FieldLabel>
              {limitProblems.has("timeZone")
                ? <FieldError id="call-limit-timeZone-hint" className="text-xs">{t("ui.models.timeZoneInvalid")}</FieldError>
                : <FieldDescription id="call-limit-timeZone-hint" className="setting-row-hint">{t("ui.models.timeZoneHint")}</FieldDescription>}</span>
              <Input id="call-limit-timeZone" className="w-44" aria-describedby="call-limit-timeZone-hint" aria-invalid={limitProblems.has("timeZone") || undefined} value={settings.callLimits.timeZone} disabled={busy} onChange={event => setSettings({ ...settings, callLimits: { ...settings.callLimits, timeZone: event.target.value } })} />
            </Field>
          </div>
        </fieldset>
        <details className="settings-disclosure"><summary className="settings-disclosure-trigger cursor-pointer text-foreground">{t("models.ratesTitle")}</summary><p className="my-3 text-sm text-muted-foreground">{t("models.ratesDescription")}</p>{rateModels.map(id => <fieldset key={id} className="mb-3 grid gap-2 sm:grid-cols-3"><legend className="break-all font-mono text-xs text-muted-foreground">{id}</legend>{([ ["inputPerMillion", t("models.rateInputLabel")], ["cacheReadPerMillion", t("models.rateCacheReadLabel")], ["cacheWritePerMillion", t("models.rateCacheWriteLabel")], ["outputPerMillion", t("models.rateOutputLabel")], ["perRequest", t("models.rateRequestLabel")] ] as const).map(([key, label]) => <label key={key} className="text-xs">{label}<Input aria-label={`${id} ${label}`} type="number" step="any" min={0} value={settings.rates[id]?.[key] ?? ""} disabled={busy} onChange={event => changeRate(id, key, event.target.value)} /></label>)}</fieldset>)}</details>
        {/* Saving belongs to the settings above it, so it sits in their footer rather than floating after the last field. */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border/55 pt-4"><p role={limitProblems.size ? "status" : undefined} className={limitProblems.size ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{limitProblems.size ? t("ui.models.fixLimitsBeforeSaving") : t("models.preferencesNote")}</p><Button size="sm" disabled={busy || limitProblems.size > 0 || (dirty && pendingModels.size > 0)} onClick={() => void run(save)}>{t("models.savePreferences")}</Button></footer>
      </section>
    </>}
  </>;
}
