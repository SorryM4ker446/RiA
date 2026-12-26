import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { zhCN } from "@/lib/locale/zh-CN";
import { enUS } from "@/lib/locale/en-US";
import { applyLocale, formatDateTime, formatList, formatRelativeTime, getLocale, localizeMessage, normalizeLocale, subscribeLocale, systemLocale, t, tf } from "@/lib/locale";
import { ASSISTANT_BASE_PROMPT } from "@/lib/prompts";
import { getApiErrorMessage } from "@/lib/api-error-message";
import { readToolError } from "@/lib/ai/ui-message";
import { editConflict } from "@/lib/project-files/edits";
import { apiErrorPayload } from "@/lib/server/api-error";

test("lists and counts take the interface language's punctuation", () => {
  assert.equal(formatList(["PDF", "Word", "Markdown", "TXT"], "en-US"), "PDF, Word, Markdown, TXT");
  assert.equal(formatList(["财务", "IT", "人事"], "zh-CN"), "财务、IT、人事");
  assert.equal(formatList(["travel"], "en-US"), "travel");
  assert.equal(formatList([], "zh-CN"), "");
  const count = (locale: "zh-CN" | "en-US") => `${t("documents.sourcesTitle", locale)}${t("documents.countOpen", locale)}7${t("documents.countClose", locale)}`;
  assert.equal(count("en-US"), "Document references (7)");
  assert.equal(count("zh-CN"), "文档参考（7）");
  // Full-width punctuation is outside the CJK range the catalog test checks, so English text could carry it unnoticed.
  for (const [key, value] of Object.entries(enUS)) assert.doesNotMatch(value, /[、，。（）：；]/, `${key} has Chinese punctuation`);
  // Interface code joins lists through formatList; a hard-coded Chinese separator shows "、" in English.
  const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? files(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []);
  const hardCoded = files("src").filter(file => !file.replaceAll("\\", "/").startsWith("src/lib/locale/") && /\.join\(\s*["'`]、["'`]\s*\)/.test(readFileSync(file, "utf8")));
  assert.deepEqual(hardCoded, []);
});

test("English covers the Chinese catalog and preserves all interpolation variables", () => {
  assert.deepEqual(Object.keys(enUS).sort(), Object.keys(zhCN).sort());
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const key of Object.keys(zhCN) as Array<keyof typeof zhCN>) {
    assert.ok(enUS[key].length, `${key} is empty`);
    assert.deepEqual(placeholders(enUS[key]), placeholders(zhCN[key]), `${key} has mismatched variables`);
    assert.doesNotMatch(enUS[key], /[\u4e00-\u9fff]/, `${key} still contains Chinese interface copy`);
  }
});

test("the default is Chinese, unsupported preferences fall back, and server rendering stays isolated", () => {
  for (const value of [null, undefined, "fr-FR", "en", {}, "zh-CN"]) assert.equal(normalizeLocale(value), "zh-CN");
  assert.equal(normalizeLocale("en-US"), "en-US");
  applyLocale("en-US");
  assert.equal(getLocale(), "zh-CN");
  assert.equal(t("nav.settings"), "设置");
  assert.equal(t("nav.settings", "en-US"), "Settings");
  assert.equal(tf("chat.subagent.runningFor", { seconds: 3 }, "en-US"), "Running · 3s");
  assert.match(tf("chat.subagent.runningFor", {}, "en-US"), /\{seconds\}/);
  const date = new Date("2026-10-20T12:00:00Z");
  const options: Intl.DateTimeFormatOptions = { timeZone: "UTC", month: "long", day: "numeric" };
  assert.equal(formatDateTime(date, options, "en-US"), date.toLocaleString("en-US", options));
});

test("relative times follow the current clock and locale across minute, day and year boundaries", () => {
  const now = new Date(2026, 5, 18, 12).getTime();
  for (const locale of ["zh-CN", "en-US", "zh-CN"] as const) {
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    assert.equal(formatRelativeTime(now, now, locale), relative.format(0, "second"));
    assert.equal(formatRelativeTime(now, now + 60_000, locale), relative.format(-1, "minute"));
    assert.equal(formatRelativeTime(new Date(2026, 5, 17, 23), now, locale), relative.format(-1, "day"));
    for (const year of [2026, 2025]) {
      const date = new Date(year, 5, 11, 12);
      const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
      if (year !== 2026) options.year = "numeric";
      assert.equal(formatRelativeTime(date, now, locale), date.toLocaleDateString(locale, options));
    }
    assert.equal(formatRelativeTime("invalid", now, locale), "invalid");
  }
});

test("cached local dates follow a system time zone change while explicit zones stay fixed", () => {
  const previous = process.env.TZ;
  const now = Date.parse("2026-06-18T12:00:00Z");
  const options: Intl.DateTimeFormatOptions[] = [{}, { timeStyle: "long" }, { timeZoneName: "short" }, { timeZone: "UTC" }];
  try {
    // Los Angeles and Phoenix share a summer offset but differ in winter.
    for (const zone of ["UTC", "America/Los_Angeles", "America/Phoenix", "Asia/Kathmandu", "UTC"]) {
      process.env.TZ = zone;
      for (const date of [new Date("2025-07-01T07:30:00Z"), new Date("2025-01-01T01:30:00Z"), new Date("1880-01-01T01:30:00Z")]) {
        const expected = date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
        assert.equal(formatRelativeTime(date, now, "en-US"), expected, zone);
        for (const fields of options) assert.equal(formatDateTime(date, fields, "en-US"), date.toLocaleString("en-US", fields), zone);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("formatted dates read exactly as toLocaleString does, whether the formatter is new or reused", () => {
  const dates = [new Date("2026-10-20T12:00:00Z"), new Date("2025-01-03T23:59:30Z"), new Date("2026-03-08T09:05:00Z")];
  const optionSets: Intl.DateTimeFormatOptions[] = [
    {},
    { timeZone: "UTC" },
    { timeZone: "Asia/Shanghai", timeZoneName: "short" },
    { hour: "numeric", minute: "2-digit" },
    { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
    { month: "short", day: "numeric" },
    { dateStyle: "short", timeStyle: "short" },
    { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
  ];
  for (const locale of ["zh-CN", "en-US"] as const) {
    for (const options of optionSets) {
      for (const date of dates) {
        // Twice: the second call is answered by the formatter the first one kept.
        for (let call = 0; call < 2; call++) assert.equal(formatDateTime(date, options, locale), date.toLocaleString(locale, options), `${locale} ${JSON.stringify(options)} ${date.toISOString()}`);
      }
    }
    assert.equal(formatDateTime("2026-10-20T12:00:00Z", {}, locale), new Date("2026-10-20T12:00:00Z").toLocaleString(locale));
    assert.equal(formatDateTime("not a date", {}, locale), new Date("not a date").toLocaleString(locale));
  }
  assert.throws(() => formatDateTime(new Date(), { timeZone: "Not/AZone" }, "en-US"), RangeError);
});

test("renderer subscriptions update copy and dates without changing unknown or user content", () => {
  const conflict = apiErrorPayload(editConflict({ path: "docs/notes.txt", readTool: "readProjectFile" }, "target-changed", "server.editConflict.targetNotText"));
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { lang: "zh-CN" } } });
  let calls = 0;
  const unsubscribe = subscribeLocale(() => calls++);
  try {
    applyLocale("en-US");
    assert.equal(document.documentElement.lang, "en-US");
    assert.equal(t("nav.home"), "Home");
    assert.equal(localizeMessage("无法读取媒体资源库。"), "Could not load the media library.");
    assert.equal(localizeMessage("用户自己的内容 123"), "用户自己的内容 123");
    assert.match(getApiErrorMessage(conflict), /docs\/notes\.txt: The target is no longer a supported text format/);
    assert.match(readToolError(JSON.stringify(conflict)), /docs\/notes\.txt: The target is no longer a supported text format/);
    applyLocale("en-US");
    assert.equal(calls, 1);
    applyLocale("zh-CN");
    assert.equal(localizeMessage("Could not load the media library."), "无法读取媒体资源库。");
    assert.match(getApiErrorMessage(conflict), /docs\/notes\.txt：目标已不是支持的文本格式/);
    assert.equal(calls, 2);
    unsubscribe();
    applyLocale("en-US");
    assert.equal(calls, 2);
  } finally {
    unsubscribe();
    applyLocale("zh-CN");
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
  }
});

test("system language negotiation honors preference order and manual choices", () => {
  assert.equal(systemLocale(["zh-Hans-CN", "en-US"]), "zh-CN");
  assert.equal(systemLocale(["zh-TW"]), "zh-CN");
  assert.equal(systemLocale(["en-GB", "zh-CN"]), "en-US");
  assert.equal(systemLocale(["fr-FR", "zh-CN"]), "zh-CN");
  assert.equal(systemLocale(["fr-FR"]), "en-US");
  assert.equal(systemLocale([]), "en-US");
  assert.equal(normalizeLocale(null, "en-US"), "en-US");
  assert.equal(normalizeLocale("invalid", "en-US"), "en-US");
  assert.equal(normalizeLocale("zh-CN", "en-US"), "zh-CN");
});

test("chat instructions follow the latest user language independently of interface and tool text", () => {
  assert.match(ASSISTANT_BASE_PROMPT, /language of the user's latest message/);
  assert.match(ASSISTANT_BASE_PROMPT, /unless they ask for another/);
  assert.match(ASSISTANT_BASE_PROMPT, /Interface, tool and document languages do not decide the reply language/);
  assert.match(ASSISTANT_BASE_PROMPT, /language set in the user.s preferences when one is given/);
});

test("translated labels preserve word boundaries and interpolate user content", () => {
  for (const locale of ["zh-CN", "en-US"] as const) {
    const english = locale === "en-US";
    assert.equal(tf("ui.assistants.template-details.templateDetails2", { name: "User template" }, locale), english ? "Template details · User template" : "模板详情 · User template");
    assert.equal(tf("ui.document-processor.document-download.download", { format: "Word", filename: "notes.docx" }, locale), english ? "Download Word · notes.docx" : "下载 Word · notes.docx");
    assert.equal(tf("ui.chat.approval-dock.more", { count: 1 }, locale), english ? "1 more" : "还有 1 项");
    assert.equal(tf("ui.knowledge.retrieval-evaluation.semanticReviewComplete", { completed: 0, total: 1, failed: 1, skipped: 0 }, locale), english ? "Semantic review complete 0/1 · Failed 1 · Not run 0" : "语义评审完成 0/1 · 失败 1 · 未运行 0");
    assert.equal(tf("ui.knowledge.document-status.processing", { v0: 2, v1: 5 }, locale), english ? "Processing 2/5" : "处理中 2/5");
  }
});
