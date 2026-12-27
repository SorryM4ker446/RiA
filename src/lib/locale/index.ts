import { zhCN, type MessageKey } from "./zh-CN";
import { enUS } from "./en-US";

export const DEFAULT_LOCALE = "zh-CN";
export const LOCALE_STORAGE_KEY = "ui:locale";
export type Locale = "zh-CN" | "en-US";

export function normalizeLocale(value: unknown, fallback: Locale = DEFAULT_LOCALE): Locale {
  return value === "en-US" || value === "zh-CN" ? value : fallback;
}

export function systemLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return "zh-CN";
    if (/^en(?:-|$)/i.test(language)) return "en-US";
  }
  return "en-US";
}

// Server copy and model prompts never inherit a browser's preference.
let rendererLocale: Locale = DEFAULT_LOCALE;
const listeners = new Set<() => void>();
export function getLocale(): Locale {
  return typeof window === "undefined" ? DEFAULT_LOCALE : rendererLocale;
}
export function subscribeLocale(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function applyLocale(locale: Locale) {
  if (typeof window === "undefined") return;
  document.documentElement.lang = locale;
  if (rendererLocale === locale) return;
  rendererLocale = locale;
  listeners.forEach(listener => listener());
}

export function t(key: MessageKey, locale: Locale = getLocale()): string {
  return (locale === "en-US" ? enUS : zhCN)[key];
}
/** Items as one list in running text: "A、B、C" in Chinese, "A, B, C" in English. */
export function formatList(items: readonly string[], locale: Locale = getLocale()): string {
  return items.join(locale === "en-US" ? ", " : "、");
}
export function tf(key: MessageKey, vars: Record<string, string | number>, locale: Locale = getLocale()): string {
  return t(key, locale).replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}
// Building a formatter is far costlier than using one, and `toLocaleString` builds one
// on every call: a transcript re-rendered on each streamed delta spent most of the
// stream formatting the same message times. The keys are the option sets the
// interface uses, so the cache stays small.
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const dateTimeComponents = ["weekday", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "dateStyle", "timeStyle"] as const;
function offsetZone(offset: number) {
  const minutes = Math.abs(offset);
  return `${offset > 0 ? "-" : "+"}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
/** The same text as `Date#toLocaleString(locale, options)`, from a reused formatter. */
export function formatDateTime(value: string | number | Date, options: Intl.DateTimeFormatOptions = {}, locale: Locale = getLocale()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return date.toLocaleString(locale, options);
  // Intl captures the system zone at construction. Use this instant's local
  // offset across zone and DST changes, except for names and historical seconds.
  const offset = options.timeZone === undefined ? date.getTimezoneOffset() : null;
  if (offset !== null && (options.timeZoneName || options.timeStyle === "long" || options.timeStyle === "full" || date.getSeconds() !== date.getUTCSeconds())) {
    return date.toLocaleString(locale, options);
  }
  const key = `${locale}|${offset}|${JSON.stringify(options)}`;
  let formatter = dateTimeFormats.get(key);
  if (!formatter) {
    // With no date or time field named, `toLocaleString` shows both; a formatter alone shows only the date.
    const named = dateTimeComponents.some(name => options[name] !== undefined);
    const fields: Intl.DateTimeFormatOptions = named ? options : { ...options, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" };
    formatter = new Intl.DateTimeFormat(locale, offset === null ? fields : { ...fields, timeZone: offsetZone(offset) });
    dateTimeFormats.set(key, formatter);
  }
  return formatter.format(date);
}
const relativeTimeFormats = new Map<Locale, Intl.RelativeTimeFormat>();
/**
 * Recent moments read relative ("刚刚", "5 分钟前", "昨天"); anything older than a week reads as a
 * date, with the year only when it differs from now's. Under an hour counts minutes; past that, days
 * are calendar days, so earlier today counts hours and last night reads "昨天".
 */
export function formatRelativeTime(value: string | number | Date, now: number = Date.now(), locale: Locale = getLocale()): string {
  const date = new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time)) return String(value);
  const seconds = Math.round((time - now) / 1000);
  let relative = relativeTimeFormats.get(locale);
  if (!relative) {
    relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeTimeFormats.set(locale, relative);
  }
  if (Math.abs(seconds) < 45) return relative.format(0, "second");
  if (Math.abs(seconds) < 3600) return relative.format(Math.round(seconds / 60), "minute");
  const startOfDay = (moment: number) => { const day = new Date(moment); day.setHours(0, 0, 0, 0); return day.getTime(); };
  const days = Math.round((startOfDay(time) - startOfDay(now)) / 86_400_000);
  if (days === 0) return relative.format(Math.round(seconds / 3600), "hour");
  if (Math.abs(days) < 7) return relative.format(days, "day");
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return formatDateTime(date, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }, locale);
}
export function formatNumber(value: number, options: Intl.NumberFormatOptions = {}): string {
  return value.toLocaleString(getLocale(), options);
}

const messageKeys = Object.keys(zhCN) as MessageKey[];
const knownMessages = new Map<string, MessageKey>();
for (const key of messageKeys) {
  if (!knownMessages.has(zhCN[key])) knownMessages.set(zhCN[key], key);
  if (!knownMessages.has(enUS[key])) knownMessages.set(enUS[key], key);
}

/** Localize known application metadata/errors at the display boundary only.
 * Never apply this to user documents, conversation text, or model output. */
export function localizeMessage(value: string): string {
  const key = knownMessages.get(value);
  return key ? t(key) : value;
}

export type { MessageKey };
