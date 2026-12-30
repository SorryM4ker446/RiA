import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, safeStorage } from "electron";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";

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

export type DesktopSettingsInput = {
  locale?: DesktopLocale;
  openrouterApiKey?: string;
  deepseekApiKey?: string;
  clearOpenrouterApiKey?: boolean;
  clearDeepseekApiKey?: boolean;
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

export type DesktopSettingsView = {
  locale: DesktopLocale;
  hasOpenrouterApiKey: boolean;
  hasDeepseekApiKey: boolean;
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

type StoredDesktopSettings = {
  locale?: DesktopLocale;
  version: 1;
  encryptedOpenrouterApiKey?: string;
  // Each provider keeps its own key. They are not interchangeable and neither
  // is derivable from the other, so a provider can be configured on its own.
  encryptedDeepseekApiKey?: string;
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
  const strings = [
    settings.locale, settings.closeBehaviour, settings.globalHotkey, settings.outboundProxyUrl,
    settings.openrouterSiteName, settings.openrouterHttpReferer, settings.encryptedOpenrouterApiKey,
    settings.encryptedDeepseekApiKey, settings.encryptedExtensionKey,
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
  return input.openrouterApiKey !== undefined || input.deepseekApiKey !== undefined
    || input.clearOpenrouterApiKey || input.clearDeepseekApiKey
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

  private async encrypt(value: string): Promise<string> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Operating-system credential encryption is not available.");
    }
    return (await safeStorage.encryptStringAsync(value)).toString("base64");
  }

  private async decrypt(value: string | undefined): Promise<string> {
    if (!value) return "";
    if (!safeStorage.isEncryptionAvailable()) return "";
    const result = await safeStorage.decryptStringAsync(Buffer.from(value, "base64"));
    return result.result;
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
    return {
      locale: this.resolveLocale(stored.locale),
      hasOpenrouterApiKey: Boolean(stored.encryptedOpenrouterApiKey),
      hasDeepseekApiKey: Boolean(stored.encryptedDeepseekApiKey),
      outboundProxyUrl: stored.outboundProxyUrl || "",
      webFakeIpDoh: stored.webFakeIpDoh === true,
      openrouterSiteName: stored.openrouterSiteName || "",
      openrouterHttpReferer: stored.openrouterHttpReferer || "",
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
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

    if (input.clearOpenrouterApiKey) delete next.encryptedOpenrouterApiKey;
    if (input.clearDeepseekApiKey) delete next.encryptedDeepseekApiKey;

    const openrouterApiKey = normalizeText(input.openrouterApiKey, 4096);
    const deepseekApiKey = normalizeText(input.deepseekApiKey, 4096);
    // Re-encryption produces fresh ciphertext. Compare the effective value
    // before replacing a key. A damaged saved key can still be replaced.
    if (openrouterApiKey && !input.clearOpenrouterApiKey && openrouterApiKey !== await this.decrypt(current.encryptedOpenrouterApiKey).catch(() => "")) {
      next.encryptedOpenrouterApiKey = await this.encrypt(openrouterApiKey);
    }
    if (deepseekApiKey && !input.clearDeepseekApiKey && deepseekApiKey !== await this.decrypt(current.encryptedDeepseekApiKey).catch(() => "")) {
      next.encryptedDeepseekApiKey = await this.encrypt(deepseekApiKey);
    }
    const restarting = current.encryptedOpenrouterApiKey !== next.encryptedOpenrouterApiKey
      || current.encryptedDeepseekApiKey !== next.encryptedDeepseekApiKey
      || !isDeepStrictEqual(connectionSettings(current), connectionSettings(next));
    if (restarting) await change?.acquire();
    change?.assertCurrent();
    this.writeStored(current, next);
    return { settings: await this.getView(), restarting };
  }

  async getServerEnvironment(): Promise<Record<string, string>> {
    const stored = this.readStored();
    const openrouterApiKey = await this.decrypt(stored.encryptedOpenrouterApiKey);
    const deepseekApiKey = await this.decrypt(stored.encryptedDeepseekApiKey);
    // One persistent, OS-protected key encrypts extension credentials in SQLite.
    // Keep it out of the renderer view and portable workspace archives.
    const extensionKey = safeStorage.isEncryptionAvailable() ? await this.enqueue(async () => {
      const current = this.readStored();
      // An unreadable wrapping key disables credential-backed extensions. Do
      // not replace it silently or prevent the rest of the workspace opening.
      if (current.encryptedExtensionKey) return this.decrypt(current.encryptedExtensionKey).catch(() => "");
      const key = randomBytes(32).toString("base64");
      this.writeStored(current, { ...current, encryptedExtensionKey: await this.encrypt(key) });
      return key;
    }) : "";
    return {
      RIA_EXTENSION_KEY: extensionKey,
      OPENROUTER_API_KEY: openrouterApiKey,
      DEEPSEEK_API_KEY: deepseekApiKey,
      ...connectionSettings(stored),
      // Until the user chooses a language in the app, unattended work is worded in this one.
      RIA_INTERFACE_LOCALE: this.resolveLocale(stored.locale),
    };
  }
}
