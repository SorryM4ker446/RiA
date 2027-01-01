import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, safeStorage } from "electron";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type BuiltinProviderId, credentialRevisionEnv, gatewayDraft, type GatewayChange, type GatewayView, normalizeProviderApiKey, providerCredentials, type ProviderId, type ProviderKeyInput, type ProviderKeyStatus, type StoredProviderKeys } from "./model-providers";

/**
 * What closing the window does.
 *
 * `quit` is the default and stays the default. An assistant that keeps running
 * in the tray is a resident process the user did not ask for: it is harder to
 * notice, harder to stop, and it keeps a local service listening after the
 * window is gone. Becoming resident is something the user turns on, not
 * something the app does to itself.
 */
export type DesktopCloseBehaviour = "quit" | "tray";

export type DesktopWindowBounds = { x: number; y: number; width: number; height: number };

/** The task events the desktop can announce with a system notification, by notice title. */
export const TASK_NOTICE_EVENTS = ["task-finished", "task-unverified", "task-failed", "task-needs-approval", "task-skipped", "task-missed"] as const;
export type TaskNoticeEvent = (typeof TASK_NOTICE_EVENTS)[number];
export type TaskNotificationPreferences = Record<TaskNoticeEvent, boolean>;

/** Every event is announced unless the user turned it off: a missing entry means on. */
function taskNotificationsOf(stored: Partial<TaskNotificationPreferences> | undefined): TaskNotificationPreferences {
  return Object.fromEntries(TASK_NOTICE_EVENTS.map(event => [event, stored?.[event] !== false])) as TaskNotificationPreferences;
}

export type DesktopLocale = "zh-CN" | "en-US";

export function systemDesktopLocale(languages: readonly string[]): DesktopLocale {
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return "zh-CN";
    if (/^en(?:-|$)/i.test(language)) return "en-US";
  }
  return "en-US";
}

export type DesktopSettingsInput = ProviderKeyInput & {
  gatewayChange?: GatewayChange;
  locale?: DesktopLocale;
  outboundProxyUrl?: string;
  webFakeIpDoh?: boolean;
  openrouterSiteName?: string;
  openrouterHttpReferer?: string;
  closeBehaviour?: DesktopCloseBehaviour;
  globalHotkey?: string;
  windowBounds?: DesktopWindowBounds;
  autoCheckUpdates?: boolean;
  /** Changes only the events named; the others keep what they were. */
  taskNotifications?: Partial<TaskNotificationPreferences>;
};

export type DesktopSettingsView = ProviderKeyStatus & {
  gateways?: GatewayView[];
  unreadableKeys?: BuiltinProviderId[];
  locale: DesktopLocale;
  outboundProxyUrl: string;
  webFakeIpDoh: boolean;
  openrouterSiteName: string;
  openrouterHttpReferer: string;
  encryptionAvailable: boolean;
  closeBehaviour: DesktopCloseBehaviour;
  globalHotkey: string;
  windowBounds: DesktopWindowBounds | null;
  autoCheckUpdates: boolean;
  taskNotifications: TaskNotificationPreferences;
};

type StoredGateway = Omit<GatewayView, "hasKey"> & { encryptedKey: string };

function publicGateway(value: StoredGateway) {
  const draft = gatewayDraft(value);
  if (!draft?.id || !draft.revision || typeof value.encryptedKey !== "string" || draft.apiKey !== undefined) {
    throw new Error("Invalid saved model connection.");
  }
  return { ...draft, id: draft.id, revision: draft.revision };
}

type StoredDesktopSettings = StoredProviderKeys & {
  gateways?: StoredGateway[];
  locale?: DesktopLocale;
  version: 1;
  encryptedExtensionKey?: string;
  outboundProxyUrl?: string;
  webFakeIpDoh?: boolean;
  openrouterSiteName?: string;
  openrouterHttpReferer?: string;
  closeBehaviour?: DesktopCloseBehaviour;
  windowBounds?: DesktopWindowBounds;
  globalHotkey?: string;
  // Absent means on: checking reads one small signed file and installs nothing.
  autoCheckUpdates?: boolean;
  taskNotifications?: Partial<TaskNotificationPreferences>;
};

// Check the types consumed by this version. Keep additional fields and notice
// events intact, and leave decryption failures to the credential reader.
function hasValidFieldTypes(settings: StoredDesktopSettings) {
  if (settings.gateways !== undefined && (!Array.isArray(settings.gateways) || new Set(settings.gateways.map(row => publicGateway(row).id)).size !== settings.gateways.length)) return false;
  const strings = [
    settings.locale, settings.closeBehaviour, settings.globalHotkey, settings.outboundProxyUrl,
    settings.openrouterSiteName, settings.openrouterHttpReferer, settings.encryptedExtensionKey,
    ...providerCredentials.map(({ stored }) => settings[stored]),
  ];
  if (strings.some(value => value !== undefined && typeof value !== "string")) return false;
  if ([settings.autoCheckUpdates, settings.webFakeIpDoh].some(value => value !== undefined && typeof value !== "boolean")) return false;
  const { windowBounds: bounds, taskNotifications: notices } = settings;
  if (bounds !== undefined && (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite))) return false;
  return notices === undefined || (notices !== null && typeof notices === "object" && !Array.isArray(notices)
    && TASK_NOTICE_EVENTS.every(event => notices[event] === undefined || typeof notices[event] === "boolean"));
}

/**
 * A global shortcut, or nothing.
 *
 * The form itself is validated by the operating system at registration rather
 * than here, so this only bounds the length and rejects the obvious nothing. A
 * combination the system refuses is reported as a conflict, not stored as if it
 * had worked.
 */
function normalizeHotkey(value: string | undefined): string {
  return normalizeText(value, 64).replace(/\s+/g, "");
}

function normalizeText(value: string | undefined, maxLength: number): string {
  return (value || "").trim().slice(0, maxLength);
}

function normalizeHttpUrl(value: string | undefined, label: string): string {
  const normalized = normalizeText(value, 2048);
  if (!normalized) return "";
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https.`);
  }
  return parsed.toString();
}

type ServiceChange = {
  acquire(): Promise<void>;
  assertCurrent(): void;
};

export function includesServiceSettings(input: DesktopSettingsInput) {
  return input.gatewayChange !== undefined || providerCredentials.some(field => input[field.input] !== undefined || input[field.clear])
    || input.outboundProxyUrl !== undefined || input.webFakeIpDoh !== undefined
    || input.openrouterSiteName !== undefined || input.openrouterHttpReferer !== undefined;
}

function connectionSettings(stored: StoredDesktopSettings) {
  return {
    OUTBOUND_PROXY_URL: stored.outboundProxyUrl || "",
    RIA_WEB_FAKE_IP_DOH: stored.webFakeIpDoh === true ? "1" : "0",
    OPENROUTER_SITE_NAME: stored.openrouterSiteName || "RiA Desktop",
    OPENROUTER_HTTP_REFERER: stored.openrouterHttpReferer || "",
  };
}

export class DesktopSettingsStore {
  constructor(private readonly settingsFile: string, private readonly systemLanguages = app.getPreferredSystemLanguages()) {}

  // A key store may unlock while the desktop service is still using its
  // startup environment. Keep only IDs, never a second copy of a key.
  private unavailableAtLaunch = new Set<string>();

  /*
   * Two writers, one file.
   *
   * Every write is a read-modify-write of the same record: the settings screen
   * rewrites the credentials and the proxy, and the debounced window geometry
   * rewrites the bounds. Running those concurrently let whichever finished second
   * write back a snapshot taken before the other one landed, so a resize followed
   * by a key save reverted the geometry. Serialising them costs one write in
   * flight at a time, which is what a single settings file can hold anyway.
   */
  private writes: Promise<unknown> = Promise.resolve();

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work, work);
    this.writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private readStored(): StoredDesktopSettings {
    let parsed: StoredDesktopSettings & { encryptedTavilyApiKey?: unknown };
    try {
      parsed = JSON.parse(readFileSync(this.settingsFile, "utf8"));
      if (!Number.isSafeInteger(parsed?.version) || parsed.version < 1) throw new Error("Invalid settings version");
      if (parsed.version === 1 && !hasValidFieldTypes(parsed)) throw new Error("Invalid settings fields");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1 };
      throw new Error(systemDesktopLocale(this.systemLanguages) === "en-US"
        ? `Desktop settings are unreadable. Check file access or restore a backup after closing RiA.\n${this.settingsFile}`
        : `无法读取桌面设置。请检查文件权限，或在退出 RiA 后从备份恢复。\n${this.settingsFile}`);
    }
    if (parsed.version !== 1) {
      throw new Error(systemDesktopLocale(this.systemLanguages) === "en-US"
        ? `This RiA version cannot read desktop settings version ${parsed.version}. Use the version that saved them or restore a compatible backup after closing RiA.\n${this.settingsFile}`
        : `当前 RiA 不支持第 ${parsed.version} 版桌面设置。请使用保存该文件的 RiA 版本，或在退出后恢复兼容的备份。\n${this.settingsFile}`);
    }
    // Search runs through the model providers now. A key saved for the former
    // separate search service is dropped, so the next write removes it.
    const { encryptedTavilyApiKey: _retired, ...settings } = parsed;
    return settings;
  }

  private writeStored(current: StoredDesktopSettings, settings: StoredDesktopSettings) {
    // Encryption or a service handoff can yield while another version replaces the file.
    if (!isDeepStrictEqual(current, this.readStored())) throw new Error("Desktop settings changed. Reopen settings before saving.");
    if (!hasValidFieldTypes(settings)) throw new Error("Invalid desktop settings.");
    const temporaryFile = join(dirname(this.settingsFile), `.settings-${process.pid}.tmp`);
    writeFileSync(temporaryFile, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryFile, this.settingsFile);
  }

  private async encryptionAvailable(): Promise<boolean> {
    try {
      return safeStorage.isEncryptionAvailable() && await safeStorage.isAsyncEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private async encrypt(value: string): Promise<string> {
    if (!await this.encryptionAvailable()) {
      throw new Error("Operating-system credential encryption is not available.");
    }
    return (await safeStorage.encryptStringAsync(value)).toString("base64");
  }

  private async decrypt(value: string | undefined, available?: boolean): Promise<string> {
    if (!value || !(available ?? await this.encryptionAvailable())) return "";
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(value, "base64"))).result;
    } catch {
      // One damaged or OS-bound credential must not block the workspace.
      // Leave its ciphertext intact until the user clears or replaces it.
      return "";
    }
  }

  private async readCredentials(stored: StoredDesktopSettings) {
    const encryptionAvailable = await this.encryptionAvailable();
    // Explicit empty values keep the shell and .env from supplying missing keys.
    const keys: Record<string, string> = {};
    for (const field of providerCredentials) keys[field.apiKeyEnv] = await this.decrypt(stored[field.stored], encryptionAvailable);
    const gateways = await Promise.all((stored.gateways ?? []).map(async row => ({
      metadata: publicGateway(row), apiKey: await this.decrypt(row.encryptedKey, encryptionAvailable),
    })));
    return { encryptionAvailable, keys, gateways };
  }

  /**
   * Read just the close behaviour.
   *
   * Separate from `getView` because the window close handler needs it on every
   * close, and a view that reported key status would be more than that path
   * wants to touch.
   */
  async getCloseBehaviour(): Promise<DesktopCloseBehaviour> {
    return this.readStored().closeBehaviour === "tray" ? "tray" : "quit";
  }

  /** Whether a task notice with this title is shown as a system notification. Unknown titles are shown. */
  showsTaskNotice(title: string): boolean {
    return (TASK_NOTICE_EVENTS as readonly string[]).includes(title) ? taskNotificationsOf(this.readStored().taskNotifications)[title as TaskNoticeEvent] : true;
  }

  async getGlobalHotkey(): Promise<string> {
    return normalizeHotkey(this.readStored().globalHotkey);
  }

  getAutoCheckUpdates(): boolean {
    return this.readStored().autoCheckUpdates !== false;
  }

  getLocale(): DesktopLocale {
    return this.resolveLocale(this.readStored().locale);
  }

  private resolveLocale(preference: unknown): DesktopLocale {
    if (preference === "zh-CN" || preference === "en-US") return preference;
    return systemDesktopLocale(this.systemLanguages);
  }

  /**
   * Remember where the window was.
   *
   * Written on its own rather than through `save`, because it happens on every
   * move and resize and must not disturb the credentials, the proxy or the close
   * behaviour that are stored beside it.
   */
  async saveWindowBounds(bounds: DesktopWindowBounds): Promise<void> {
    return this.enqueue(async () => {
      const current = this.readStored();
      this.writeStored(current, {
        ...current,
        windowBounds: {
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.max(900, Math.round(bounds.width)),
          height: Math.max(640, Math.round(bounds.height))
        }
      });
    });
  }

  async getView(): Promise<DesktopSettingsView> {
    const stored = this.readStored();
    const { encryptionAvailable, keys, gateways } = await this.readCredentials(stored);
    const status = Object.fromEntries(providerCredentials.map(field => [field.configured, Boolean(keys[field.apiKeyEnv])])) as ProviderKeyStatus;
    return {
      locale: this.resolveLocale(stored.locale),
      ...status,
      unreadableKeys: providerCredentials.filter(field => stored[field.stored] !== undefined && !status[field.configured]).map(field => field.id),
      gateways: gateways.map(({ metadata, apiKey }) => ({ ...metadata, hasKey: Boolean(apiKey) })),
      outboundProxyUrl: stored.outboundProxyUrl || "",
      webFakeIpDoh: stored.webFakeIpDoh === true,
      openrouterSiteName: stored.openrouterSiteName || "",
      openrouterHttpReferer: stored.openrouterHttpReferer || "",
      encryptionAvailable,
      closeBehaviour: stored.closeBehaviour === "tray" ? "tray" : "quit",
      globalHotkey: normalizeHotkey(stored.globalHotkey),
      windowBounds: stored.windowBounds ?? null,
      autoCheckUpdates: stored.autoCheckUpdates !== false,
      taskNotifications: taskNotificationsOf(stored.taskNotifications),
    };
  }

  async save(input: DesktopSettingsInput): Promise<DesktopSettingsView> {
    return (await this.saveConfiguration(input)).settings;
  }

  saveConfiguration(input: DesktopSettingsInput, change?: ServiceChange) {
    return this.enqueue(() => this.applySave(input, change));
  }

  private async changeGateway(rows: StoredGateway[], change: GatewayChange) {
    if (!change || !["delete", "save"].includes(change.action)) throw new Error("Invalid connection change.");
    const draft = change.action === "save" ? gatewayDraft(change.draft) : null;
    const target = change.action === "delete" ? change : draft;
    if (!target) throw new Error("Invalid connection settings.");
    const existing = rows.find(row => row.id === target.id);
    if ((change.action === "delete" || target.id !== undefined) && (!existing || existing.revision !== target.revision)) {
      throw new Error("Connection changed. Reopen settings and try again.");
    }
    if (!draft) return rows.filter(row => row !== existing);
    const { apiKey, ...fields } = draft;
    const duplicate = (name: string) => name.toLowerCase() === fields.name.toLowerCase();
    if (rows.some(row => row !== existing && duplicate(row.name)) || providerCredentials.some(row => duplicate(row.displayName))) {
      throw new Error("Connection name already in use.");
    }
    const sameTarget = existing && existing.baseURL === fields.baseURL && existing.protocol === fields.protocol;
    if (!sameTarget && !apiKey) throw new Error("Enter an API key for the new destination.");
    const encryptedKey = apiKey && (!sameTarget || await this.decrypt(existing.encryptedKey) !== apiKey)
      ? await this.encrypt(apiKey) : existing!.encryptedKey;
    if (existing && apiKey && change.action === "save") {
      // The editor separates pending changes to the saved account (including
      // clears) from checks made with the typed key. Legacy callers without
      // this split retain the persisted checks when retyping the same key.
      const previous = sameTarget && existing.encryptedKey === encryptedKey
        ? change.testedWithKey ? draft : publicGateway(existing) : undefined;
      const fresh = gatewayDraft({ ...draft, modelChecks: change.testedWithKey?.modelChecks,
        imageEditing: change.testedWithKey?.imageEditing });
      if (!fresh) throw new Error("Invalid connection tests.");
      const checks = new Map(previous?.modelChecks?.map(row => [row.modelId, row]));
      for (const row of fresh.modelChecks ?? []) checks.set(row.modelId, row);
      delete fields.modelChecks;
      delete fields.imageEditing;
      if (checks.size) fields.modelChecks = [...checks.values()];
      const editing = fresh.imageEditing ?? (previous?.imageModelId === fields.imageModelId ? previous?.imageEditing : undefined);
      if (editing !== undefined) fields.imageEditing = editing;
      if (!gatewayDraft(fields)) throw new Error("Invalid connection tests.");
    }
    // A changed endpoint must never inherit the old library, history or index identity.
    const next: StoredGateway = { ...fields, encryptedKey, id: sameTarget ? existing.id : `gateway-${randomUUID()}`,
      revision: existing?.revision ?? randomUUID() };
    if (isDeepStrictEqual(existing, next)) return rows;
    if (existing) next.revision = randomUUID();
    return existing ? rows.map(row => row === existing ? next : row) : [...rows, next];
  }

  private async applySave(input: DesktopSettingsInput, change?: ServiceChange) {
    const current = this.readStored();
    if (input.locale !== undefined && input.locale !== "zh-CN" && input.locale !== "en-US") {
      throw new Error("Unsupported interface language.");
    }
    /*
     * Only what was supplied is written.
     *
     * Normalising every field on every save meant that a partial save — the hotkey
     * picker sending `{ globalHotkey }`, the close-behaviour card sending
     * `{ closeBehaviour }` — ran the absent ones through `normalizeText` and wrote
     * empty strings, silently clearing the user's proxy, site name and referrer.
     * Each of those screens is a control on the same record, not an editor of it.
     */
    const next: StoredDesktopSettings = {
      ...current,
      version: 1,
      ...(input.locale === undefined ? {} : { locale: input.locale }),
      ...(input.outboundProxyUrl === undefined ? {} : { outboundProxyUrl: normalizeHttpUrl(input.outboundProxyUrl, "Proxy URL") }),
      ...(input.webFakeIpDoh === undefined ? {} : { webFakeIpDoh: input.webFakeIpDoh === true }),
      ...(input.openrouterSiteName === undefined ? {} : { openrouterSiteName: normalizeText(input.openrouterSiteName, 200) }),
      ...(input.openrouterHttpReferer === undefined ? {} : { openrouterHttpReferer: normalizeHttpUrl(input.openrouterHttpReferer, "HTTP referrer") }),
      ...(input.closeBehaviour === "tray" || input.closeBehaviour === "quit" ? { closeBehaviour: input.closeBehaviour } : {}),
      globalHotkey: input.globalHotkey === undefined ? current.globalHotkey : normalizeHotkey(input.globalHotkey),
      ...(typeof input.autoCheckUpdates === "boolean" ? { autoCheckUpdates: input.autoCheckUpdates } : {}),
      ...(input.taskNotifications && typeof input.taskNotifications === "object" ? {
        taskNotifications: {
          ...current.taskNotifications,
          ...Object.fromEntries(TASK_NOTICE_EVENTS.flatMap(event => typeof input.taskNotifications![event] === "boolean" ? [[event, input.taskNotifications![event]]] : [])),
        },
      } : {}),
      ...(input.windowBounds ? { windowBounds: input.windowBounds } : {})
    };

    const refreshProviders: ProviderId[] = [];
    let restoredProvider = false;
    for (const field of providerCredentials) {
      const clear = input[field.clear];
      if (clear !== undefined && typeof clear !== "boolean") throw new Error("Invalid API key deletion.");
      if (clear) {
        delete next[field.stored];
        continue;
      }
      const key = normalizeProviderApiKey(input[field.input]);
      if (key === null) throw new Error(`Invalid ${field.displayName} API key.`);
      if (!key) continue;
      if (this.unavailableAtLaunch.has(field.id)) restoredProvider = true;
      // Re-encryption produces fresh ciphertext. Compare the effective value
      // before replacing a key. A damaged saved key can still be replaced.
      if (key !== await this.decrypt(current[field.stored])) {
        next[field.stored] = await this.encrypt(key);
        refreshProviders.push(field.id);
      }
    }
    if (input.gatewayChange !== undefined) next.gateways = await this.changeGateway(current.gateways ?? [], input.gatewayChange);
    const replacement = input.gatewayChange?.action === "save" ? input.gatewayChange.draft : undefined;
    if (replacement?.id && replacement.apiKey) {
      const updated = next.gateways?.find(row => row.id === replacement.id);
      if (updated && updated.encryptedKey !== current.gateways?.find(row => row.id === updated.id)?.encryptedKey) {
        refreshProviders.push(updated.id);
      }
    }
    const restored = restoredProvider || !!(replacement?.id && replacement.apiKey && this.unavailableAtLaunch.has(replacement.id));
    const restarting = restored || current.gateways !== next.gateways || providerCredentials.some(({ stored }) => current[stored] !== next[stored])
      || !isDeepStrictEqual(connectionSettings(current), connectionSettings(next));
    if (restarting) await change?.acquire();
    change?.assertCurrent();
    this.writeStored(current, next);
    return { settings: await this.getView(), restarting, refreshProviders };
  }

  async getServerEnvironment(): Promise<Record<string, string>> {
    const stored = this.readStored();
    const { encryptionAvailable, keys, gateways } = await this.readCredentials(stored);
    // One persistent, OS-protected key encrypts extension credentials in SQLite.
    // Keep it out of the renderer view and portable workspace archives.
    const extensionKey = encryptionAvailable ? await this.enqueue(async () => {
      const current = this.readStored();
      // An unreadable wrapping key disables credential-backed extensions. Do
      // not replace it silently or prevent the rest of the workspace opening.
      if (current.encryptedExtensionKey) return this.decrypt(current.encryptedExtensionKey);
      const key = randomBytes(32).toString("base64");
      const encryptedExtensionKey = await this.encrypt(key).catch(() => "");
      if (!encryptedExtensionKey) return "";
      this.writeStored(current, { ...current, encryptedExtensionKey });
      return key;
    }) : "";
    this.unavailableAtLaunch = new Set([
      ...providerCredentials.filter(field => stored[field.stored] && !keys[field.apiKeyEnv]).map(field => field.id),
      ...gateways.filter(row => !row.apiKey).map(row => row.metadata.id),
    ]);
    // The OS-encrypted record is stable across restarts and changes on
    // replacement. Never persist a fingerprint of the plaintext API key.
    const catalogs: Record<string, string> = {};
    const revision = (encrypted?: string) => encrypted ? createHash("sha256").update(encrypted).digest("hex") : "";
    for (const field of providerCredentials) {
      catalogs[credentialRevisionEnv(field.id)] = revision(keys[field.apiKeyEnv] && stored[field.stored]);
    }
    for (const [index, { metadata, apiKey }] of gateways.entries()) {
      catalogs[credentialRevisionEnv(metadata.id)] = revision(apiKey && stored.gateways?.[index].encryptedKey);
    }
    return {
      ...catalogs,
      RIA_MODEL_GATEWAYS: JSON.stringify(gateways.map(({ metadata, apiKey }) => apiKey ? { ...metadata, apiKey } : metadata)),
      RIA_EXTENSION_KEY: extensionKey,
      ...keys,
      ...connectionSettings(stored),
      // Until the user chooses a language in the app, unattended work is worded in this one.
      RIA_INTERFACE_LOCALE: this.resolveLocale(stored.locale),
    };
  }
}
