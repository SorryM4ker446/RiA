import { test as base, expect, type Page } from "@playwright/test";
import { useLightTheme } from "../helpers/theme";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { browserApi, browserData } from "../helpers/browser-api";
import { configureOfflineModels, fixtureLibraryItem } from "../helpers/model-fixture";
import { chooseOption } from "../helpers/select";
import type { GatewayView } from "../../electron/model-providers";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});

async function desktopBridge(page: Page, gateways: GatewayView[] = []) {
  await page.addInitScript(gateways => {
    const settings = { gateways, hasOpenrouterApiKey: !gateways.length, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "Control+Shift+Space", windowBounds: null };
    Object.defineProperty(window, "riaDesktop", { value: {
      getSettings: async () => settings,
      getRuntimeInfo: async () => ({ appVersion: "0.1.2", packaged: false, dataDirectory: "fixture/data", mediaDirectory: "fixture/media", logFile: "fixture/log" }),
      saveSettings: async (input: unknown) => {
        sessionStorage.setItem("desktop-settings-input", JSON.stringify(input));
        return { settings, restarting: true };
      },
    } });
  }, gateways);
}

test("default model readiness follows saved workspace preferences and leads to the models section", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", image: "google/gemini-3.1-flash-image-preview" });
  const configured = await browserData(page, "/api/models");
  await browserApi(page, "/api/models", "PUT", { ...configured, chat: { ...configured.chat, model: null } });
  await page.goto(`${app.origin}/settings`);
  const steps = page.getByRole("list", { name: "配置进度", exact: true }).getByRole("listitem");
  await expect(steps.nth(1)).toHaveAttribute("data-complete", "true");
  await expect(steps.nth(2)).toHaveAttribute("data-complete", "false");
  await expect(steps.nth(2)).toContainText("尚未保存全局默认模型");
  // The default is chosen in one place: the models section, which the step leads to.
  await expect(page.getByRole("button", { name: "保存默认模型", exact: true })).toHaveCount(0);
  await steps.nth(2).getByRole("link").click();
  await expect(page.getByRole("tab", { name: "模型", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#model-preferences")).toBeInViewport();

  expect((await browserApi(page, "/api/models", "PUT", { ...configured })).status).toBe(200);
  await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
  await expect(steps.nth(2)).toHaveAttribute("data-complete", "true");
  await expect(steps.nth(2)).toContainText("Claude Opus Offline");
  await page.reload();
  await expect(steps.nth(2)).toHaveAttribute("data-complete", "true");
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
});

function directory(mode: "chat" | "image" | "embedding", id: string, providerId = "openrouter") {
  return { providerId, mode, source: "live", skipped: 0, models: [fixtureLibraryItem(id, [mode], { providerId })] };
}

test("a restart refresh replaces earlier catalogs without losing a draft or accepting a late directory", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  let releaseLibrary!: () => void, releaseImage!: () => void;
  const library = new Promise<void>(resolve => { releaseLibrary = resolve; });
  const image = new Promise<void>(resolve => { releaseImage = resolve; });
  let starting = true;
  const requests: string[] = [];
  await page.route("**/api/models", async route => {
    if (starting) await library;
    await route.continue();
  });
  await page.route("**/api/models/catalog**", async route => {
    const request = route.request();
    if (request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({ providerId: "openrouter" });
      requests.push("refresh");
      return route.fulfill({ json: { catalogs: { openrouter: {
        chat: directory("chat", "fresh-chat"), image: directory("image", "fresh-image"),
        embedding: directory("embedding", "fresh-embedding"),
      } } } });
    }
    const query = new URL(request.url()).searchParams;
    const provider = query.get("providerId"), mode = query.get("mode");
    requests.push(provider + ":" + mode);
    if (provider === "deepseek") return route.fulfill({ json: { catalogs: {
      deepseek: { chat: directory("chat", "other-provider", "deepseek") },
    } } });
    if (mode === "chat") return route.fulfill({ status: 503, json: { error: { message: "catalog-unreachable" } } });
    await image;
    return route.fulfill({ json: { catalogs: { openrouter: { image: directory("image", "old-image") } } } });
  });
  await page.goto(app.origin + "/chat?settings=services&saved=1&refresh=openrouter");
  const catalog = page.locator("#model-catalog");
  const picker = catalog.getByRole("button", { name: "服务商", exact: true });
  const fallback = page.getByLabel("聊天备用模型", { exact: true });
  try {
    await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
    starting = false;
    await page.getByRole("button", { name: "查看模型", exact: true }).click();
    await expect(catalog.getByText(/目录暂不可用/)).toBeVisible();
    await chooseOption(fallback, "Gemini Flash Offline");
    await catalog.getByRole("tab", { name: "图片生成", exact: true }).click();
    await expect.poll(() => requests).toContain("openrouter:image");
    await picker.click();
    await page.getByRole("option", { name: /DeepSeek/ }).click();
    await expect(catalog).toContainText("other-provider");
    const refreshed = page.waitForResponse(response => response.url().endsWith("/api/models/catalog") && response.request().method() === "POST");
    releaseLibrary();
    await refreshed;
    await expect(picker).toContainText("DeepSeek");
    await picker.click();
    await page.getByRole("option", { name: /OpenRouter/ }).click();
    await catalog.getByRole("tab", { name: "图片生成", exact: true }).click();
    await expect(catalog).toContainText("fresh-image");
    const late = page.waitForResponse(response => response.url().includes("/api/models/catalog?") && response.url().includes("mode=image"));
    releaseImage();
    await (await late).finished();
    await catalog.getByRole("tab", { name: "聊天", exact: true }).click();
    await expect(catalog).toContainText("fresh-chat");
    await catalog.getByRole("tab", { name: "图片生成", exact: true }).click();
    await expect(catalog).toContainText("fresh-image");
    await expect(fallback).toHaveText("Gemini Flash Offline");
    expect(requests).toEqual(["openrouter:chat", "openrouter:image", "deepseek:chat", "refresh"]);
  } finally { releaseLibrary(); releaseImage(); }
});

test("a reopened models panel joins an active directory refresh and later reads the service cache", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requests: string[] = [];
  await page.route("**/api/models/catalog**", async route => {
    const refresh = route.request().method() === "POST";
    requests.push(route.request().method());
    if (refresh) await gate;
    const chat = directory("chat", refresh ? "refreshed" : "later-read");
    return route.fulfill({ json: { catalogs: { openrouter: { chat } } } });
  });
  const openModels = page.getByRole("tab", { name: "模型", exact: true });
  const leave = page.getByRole("tab", { name: "应用偏好", exact: true });
  const catalog = page.locator("#model-catalog");
  try {
    await page.goto(app.origin + "/chat?settings=services&saved=1&refresh=openrouter");
    await expect.poll(() => requests).toEqual(["POST"]);
    await openModels.click();
    await expect(catalog.getByRole("button", { name: "服务商" })).toContainText("OpenRouter");
    await leave.click();
    await expect(catalog).toHaveCount(0);
    await openModels.click();
    await expect(catalog.getByRole("button", { name: "服务商" })).toContainText("OpenRouter");
  } finally { release(); }
  await expect(catalog).toContainText("refreshed");
  await leave.click();
  await expect(catalog).toHaveCount(0);
  await openModels.click();
  await expect(catalog).toContainText("later-read");
  expect(requests).toEqual(["POST", "GET"]);
});

test("provider search supports keyboard selection and preserves drafts across the catalog and key settings", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat?settings=services`);
  const picker = page.getByRole("button", { name: "服务商", exact: true });
  const search = page.getByRole("combobox", { name: "搜索服务商" });
  await expect(picker).toContainText("OpenRouter");
  await picker.press("ArrowDown");
  await expect(search).toBeFocused();
  await search.fill("none-here");
  await expect(page.getByText("没有匹配的服务商")).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(0);
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.fill("OPEN");
  await expect(page.getByRole("option", { selected: true })).toContainText("OpenRouter");
  const current = await search.getAttribute("aria-activedescendant");
  await search.press("ArrowDown");
  await expect(search).not.toHaveAttribute("aria-activedescendant", current!);
  await search.fill("openai");
  await expect(page.getByRole("option", { name: /OpenAI/ })).toBeVisible();
  await search.press("Enter");
  const key = page.getByLabel("OpenAI API Key", { exact: true });
  await expect(key).toBeEnabled();
  await expect(page.locator("#service-keys input[type=password]")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "查看模型", exact: true })).toHaveCount(0);
  await key.fill("offline-openai-draft");
  await picker.click();
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(picker).toBeFocused();
  await picker.click();
  await page.getByRole("option", { name: /OpenRouter/ }).click();
  await page.getByLabel("OpenRouter API Key", { exact: true }).fill("offline-router-draft");
  // A long list must stay inside its own scroll area. Keep real catalog
  // responses and add only unconfigured display rows to the provider list.
  await page.route("**/api/models", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const extras = Array.from({ length: 60 }, (_, index) => ({
      providerId: "offline-" + index, displayName: "Fixture " + index + " " + "x".repeat(80), configured: false,
    }));
    await route.fulfill({ response, json: { ...body, providers: [...extras, ...body.providers] } });
  });
  await page.getByRole("button", { name: "查看模型", exact: true }).click();
  await expect(page.getByRole("tab", { name: "模型", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(picker).toContainText("OpenRouter");
  await picker.click();
  const list = page.getByRole("listbox", { name: "服务商", exact: true });
  await expect(list.getByRole("option", { name: /OpenRouter/ })).toBeInViewport();
  await expect(list.getByRole("option", { name: /Fixture/ })).toHaveCount(60);
  expect(await list.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
  await search.press("ArrowUp");
  await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  const active = await search.getAttribute("aria-activedescendant");
  await expect(list.locator(`[id="${active}"]`)).toBeInViewport();
  await search.fill("openai");
  await page.getByRole("option", { name: /OpenAI/ }).click();
  await page.getByRole("button", { name: "API 密钥", exact: true }).click();
  await expect(key).toHaveValue("offline-openai-draft");
  await page.getByRole("button", { name: "OpenRouter · 待保存" }).click();
  await expect(page.getByLabel("OpenRouter API Key", { exact: true })).toHaveValue("offline-router-draft");
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
});

const savedGateway: GatewayView = {
  id: "gateway-90000000-0000-4000-a000-000000000001", revision: "current-revision", name: "Team",
  baseURL: "https://team.example/v1", protocol: "responses", hasKey: true, modelId: "same-model",
  modelChecks: [{ modelId: "same-model", checks: { basic: true, stream: true, tools: true, result: true, image: null } }],
};

test("custom connection drafts separate directory access from explicit model checks and save alongside provider edits", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  const checks = { basic: true, stream: true, tools: false, result: null, image: true };
  const calls: string[] = [];
  await page.route("**/api/models/gateway", route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).search).toBe("");
    const { action, draft } = request.postDataJSON();
    calls.push(action);
    expect(draft).not.toHaveProperty("modelChecks");
    expect(draft).toMatchObject({ name: "Team", baseURL: "https://team.example/v1", protocol: "responses" });
    if (draft.apiKey === "offline-initial") return route.fulfill({ status: 401, json: { error: { message: "catalog-denied" } } });
    expect(draft.apiKey).toBe("offline-corrected");
    if (action === "catalog") return route.fulfill({ json: { models: ["choose-one", "same-model"] } });
    expect(draft.modelId).toBe("same-model");
    return route.fulfill({ json: { checks } });
  });
  await page.goto(app.origin + "/chat?settings=services");
  const picker = page.getByRole("button", { name: "服务商", exact: true });
  await page.getByLabel("OpenRouter API Key", { exact: true }).fill("offline-router");
  await picker.click();
  await page.getByRole("button", { name: "添加连接" }).click();
  const name = page.getByLabel("连接名称", { exact: true });
  const url = page.getByLabel("Base URL", { exact: true });
  const key = page.getByLabel("API Key", { exact: true });
  const model = page.getByLabel("模型 ID", { exact: true });
  const fetchModels = page.getByRole("button", { name: "获取模型", exact: true });
  const testModel = page.getByRole("button", { name: "测试模型能力", exact: true });
  const save = page.getByRole("button", { name: "保存并重启本地服务", exact: true });
  await name.fill("OpenAI");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.fill("Team");
  await url.fill("https://team.example/v1/responses");
  await expect(url).toHaveAttribute("aria-invalid", "true");
  await expect(save).toBeDisabled();
  await url.fill("https://team.example/v1/");
  await expect(page.getByText("https://team.example/v1/responses", { exact: true })).toBeVisible();
  await key.fill("offline-initial");
  await expect(testModel).toBeDisabled();
  await fetchModels.click();
  await expect(page.getByText("catalog-denied")).toBeVisible();
  await model.fill("manual-fallback");
  await expect(testModel).toBeEnabled();
  await expect(save).toBeEnabled();
  await key.fill("offline-corrected");
  await expect(page.getByText("catalog-denied")).toHaveCount(0);
  await fetchModels.click();
  await page.getByRole("combobox", { name: "从目录选择模型" }).click();
  await page.getByRole("option", { name: "same-model", exact: true }).click();
  await expect(model).toHaveValue("same-model");
  const status = page.getByRole("status").filter({ hasText: "结果回传" });
  await expect(status).toContainText(/模型目录\s*通过/);
  await expect(status).toContainText(/基础对话\s*未验证/);
  await testModel.click();
  const dialog = page.getByRole("alertdialog", { name: "测试模型能力？" });
  await expect(dialog).toContainText("可能产生费用");
  await expect(dialog).toContainText("team.example");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  expect(calls).toEqual(["catalog", "catalog"]);
  await testModel.click();
  await dialog.getByRole("button", { name: "开始测试" }).click();
  await expect(status).toContainText(/基础对话\s*通过/);
  await expect(status).toContainText(/工具调用\s*未通过/);
  await expect(status).toContainText(/结果回传\s*未验证/);
  await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
  await page.getByLabel("图像模型 ID", { exact: true }).fill("image-model");
  await page.getByLabel("嵌入模型 ID", { exact: true }).fill("embedding-model");
  await picker.click();
  await page.getByRole("option", { name: /OpenRouter/ }).click();
  await expect(page.getByLabel("OpenRouter API Key", { exact: true })).toHaveValue("offline-router");
  await page.getByRole("button", { name: /Team.*待保存/ }).click();
  await expect(key).toHaveValue("offline-corrected");
  await expect(status).toContainText(/工具调用\s*未通过/);
  await page.getByRole("button", { name: "放弃更改", exact: true }).click();
  await page.getByRole("alertdialog", { name: "放弃连接更改？" }).getByRole("button", { name: "取消" }).click();
  await expect(model).toHaveValue("same-model");
  await save.click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "null"))).toMatchObject({
    openrouterApiKey: "offline-router",
    gatewayChange: { action: "save", draft: {
      name: "Team", baseURL: "https://team.example/v1", protocol: "responses", apiKey: "offline-corrected",
      modelId: "same-model", imageModelId: "image-model", embeddingModelId: "embedding-model", modelChecks: [{ modelId: "same-model", checks }],
    } },
  });
  expect(calls).toEqual(["catalog", "catalog", "test"]);
});

test("typing a test model and pressing Enter never saves pending keys or restarts the service", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.goto(app.origin + "/chat?settings=services");
  await page.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /OpenAI/ }).click();
  await page.getByLabel("OpenAI API Key", { exact: true }).fill("offline-openai");
  await page.getByText("分项测试", { exact: true }).click();
  await page.evaluate(() => document.addEventListener("submit", () => sessionStorage.setItem("implicit-submit", "1"), true));
  for (const name of ["模型 ID", "图像模型 ID", "嵌入模型 ID"]) {
    const field = page.getByLabel(name, { exact: true });
    await field.fill("test-id");
    await field.press("Enter");
    await expect(field).toHaveValue("test-id");
  }
  expect(await page.evaluate(() => sessionStorage.getItem("implicit-submit"))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").openaiApiKey))
    .toBe("offline-openai");
});

test("official catalog choices stay scoped to each test and never start a paid probe on selection", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  const calls: string[] = [];
  await page.route("**/api/models/gateway", route => {
    calls.push(route.request().postDataJSON().action);
    return route.fulfill({ json: {
      models: ["gpt-6-luna", "gpt-5.4"], imageModels: ["gpt-image-1"], embeddingModels: ["text-embedding-3-large"],
    } });
  });
  await page.goto(app.origin + "/chat?settings=services");
  await page.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /OpenAI/ }).click();
  const key = page.getByLabel("OpenAI API Key", { exact: true });
  await key.fill("offline-openai");
  await page.getByText("分项测试", { exact: true }).click();
  await page.getByRole("button", { name: "获取模型", exact: true }).click();
  await expect(page.getByText("匹配到 4 个模型")).toBeVisible();
  const fields = [
    ["模型 ID", "gpt-6-luna", "gpt-image-1"],
    ["图像模型 ID", "gpt-image-1", "text-embedding-3-large"],
    ["嵌入模型 ID", "text-embedding-3-large", "gpt-6-luna"],
  ];
  for (const [label, id, other] of fields) {
    await page.getByRole("combobox", { name: label + " · 从目录选择模型", exact: true }).click();
    await expect(page.getByRole("option", { name: other, exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: id, exact: true }).click();
  }
  for (const [label, id] of fields) await expect(page.getByLabel(label, { exact: true })).toHaveValue(id);
  await key.fill("offline-replacement");
  await expect(page.getByRole("combobox", { name: /从目录选择模型/ })).toHaveCount(0);
  expect(calls).toEqual(["catalog"]);
});

test("stopping a repeated direct test never presents its previous success as a new result", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  const attempts = new Map<string, number>();
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models/gateway", async route => {
    const action = route.request().postDataJSON().action;
    const count = (attempts.get(action) ?? 0) + 1;
    attempts.set(action, count);
    if (count > 1) await delayed;
    return route.fulfill({ json: action === "catalog" ? { models: ["gpt-5.4"] } : {
      checks: { basic: true, stream: true, tools: true, result: true, image: true, toolImage: true },
    } });
  });
  await page.goto(app.origin + "/chat?settings=services");
  await page.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /OpenAI/ }).click();
  await page.getByLabel("OpenAI API Key", { exact: true }).fill("offline-openai");
  await page.getByText("分项测试", { exact: true }).click();
  await page.getByLabel("模型 ID", { exact: true }).fill("gpt-5.4");
  try {
    for (const name of ["获取模型", "测试模型能力"]) {
      const button = page.getByRole("button", { name, exact: true });
      const check = async () => {
        const sent = page.waitForRequest("**/api/models/gateway");
        await button.click();
        if (name === "测试模型能力") await page.getByRole("button", { name: "开始测试" }).click();
        await sent;
      };
      await check();
      await expect(button.locator("..")).toContainText(name === "获取模型" ? "匹配到 1 个模型" : "通过");
      await check();
      await page.getByRole("button", { name: "停止检查", exact: true }).click();
      await expect(button.locator("..")).toContainText("检查未完成");
    }
  } finally { release(); }
  await expect(page.getByText("检查未完成", { exact: true })).toHaveCount(2);
});

test("unsubmitted checks for the saved account survive a temporary key or protocol change without crossing accounts", async ({ page, app }) => {
  await desktopBridge(page, [{ ...savedGateway, imageModelId: "image-1", imageEditing: true }]);
  await openWorkspace(page, app.origin);
  await page.goto(app.origin + "/chat?settings=services");
  const key = page.getByLabel("API Key", { exact: true });
  const checks = page.getByRole("status").filter({ hasText: "结果回传" });
  const protocol = page.getByRole("combobox", { name: "协议" });
  await key.fill("other-account");
  await expect(checks).toContainText(/工具调用\s*未验证/);
  await key.clear();
  await expect(checks).toContainText(/工具调用\s*通过/);
  await page.getByRole("button", { name: "清除本模型验证记录", exact: true }).click();
  await key.fill("other-account");
  await key.clear();
  await expect(checks).toContainText(/工具调用\s*未验证/);
  await protocol.click();
  await page.getByRole("option", { name: /Chat Completions/ }).click();
  await protocol.click();
  await page.getByRole("option", { name: /Responses/ }).click();
  await expect(checks).toContainText(/工具调用\s*未验证/);
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").gatewayChange?.draft))
    .toEqual({ id: savedGateway.id, revision: savedGateway.revision, protocol: savedGateway.protocol, name: savedGateway.name,
      baseURL: savedGateway.baseURL, modelId: savedGateway.modelId, imageModelId: "image-1", imageEditing: true });
});

test("incomplete chat probes keep previous results and an explicit edit rejection withdraws only edit support", async ({ page, app }) => {
  await desktopBridge(page, [{ ...savedGateway, imageModelId: "image-1", imageEditing: true }]);
  await openWorkspace(page, app.origin);
  await page.route("**/api/models/gateway", route => {
    const { action } = route.request().postDataJSON();
    return route.fulfill({ json: action === "test" ? { error: "service-busy" } : { passed: false } });
  });
  await page.goto(app.origin + "/chat?settings=services");
  const start = page.getByRole("alertdialog").getByRole("button", { name: "开始测试" });
  await page.getByRole("button", { name: "测试模型能力", exact: true }).click();
  await start.click();
  await expect(page.getByText("service-busy")).toBeVisible();
  await expect(page.getByText(/已保留上次验证结果/)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "结果回传" })).toContainText(/工具调用\s*通过/);
  await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
  await page.getByText("分项测试", { exact: true }).click();
  const edit = page.getByRole("button", { name: "编辑示例图", exact: true });
  await expect(edit.locator("..")).toContainText("通过");
  await page.getByRole("button", { name: "清除编辑验证记录", exact: true }).click();
  await expect(edit.locator("..")).toContainText("未验证");
  const image = page.getByLabel("图像模型 ID", { exact: true });
  await image.fill("image-2");
  await image.fill("image-1");
  await expect(edit.locator("..")).toContainText("未验证");
  await edit.click();
  await start.click();
  await expect(edit.locator("..")).toContainText("未通过");
  await image.fill("image-2");
  await expect(edit.locator("..")).toContainText("未验证");
  await image.fill("image-1");
  await expect(edit.locator("..")).toContainText("未通过");
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").gatewayChange?.draft))
    .toMatchObject({ imageModelId: "image-1", imageEditing: false, modelChecks: savedGateway.modelChecks });
});

test("mode checks preserve other models, do not overlap a save and keep the last confirmed edit capability on service failure", async ({ page, app }, info) => {
  await desktopBridge(page, [{ ...savedGateway, imageModelId: "image-1", imageEditing: true, embeddingModelId: "embed-1" }]);
  await openWorkspace(page, app.origin);
  let finish!: () => void;
  const release = new Promise<void>(resolve => { finish = resolve; });
  const sent: string[] = [];
  await page.route("**/api/models/gateway", async route => {
    const { draft, action } = route.request().postDataJSON();
    expect(draft).not.toHaveProperty("modelChecks");
    expect(draft).not.toHaveProperty("apiKey");
    expect(draft).not.toHaveProperty("modelId");
    sent.push(action);
    if (action === "edit") {
      expect(draft).toHaveProperty("imageModelId", "image-1");
      expect(draft).not.toHaveProperty("embeddingModelId");
      await release;
      return route.fulfill({ json: { error: "temporary-busy" } });
    }
    expect(draft).toHaveProperty("embeddingModelId", "embed-1");
    expect(draft).not.toHaveProperty("imageModelId");
    return route.fulfill({ json: { passed: true } });
  });
  await page.goto(app.origin + "/chat?settings=services");
  const model = page.getByLabel("模型 ID", { exact: true });
  const image = page.getByLabel("图像模型 ID", { exact: true });
  const embedding = page.getByLabel("嵌入模型 ID", { exact: true });
  const test = page.getByRole("button", { name: "测试模型能力", exact: true });
  const save = page.getByRole("button", { name: "保存并重启本地服务", exact: true });
  const start = page.getByRole("alertdialog").getByRole("button", { name: "开始测试" });
  await model.fill("new-model");
  await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
  await page.getByText("分项测试", { exact: true }).click();
  const embed = page.getByRole("button", { name: "生成嵌入", exact: true });
  await embed.click();
  await start.click();
  await expect(embed.locator("..")).toContainText("通过");
  await image.fill("image-2");
  await expect(embed.locator("..")).toContainText("通过");
  await image.fill("image-1");
  await page.getByRole("button", { name: "编辑示例图", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("image-1");
  await start.click();
  try {
    await expect.poll(() => sent).toEqual(["embedding", "edit"]);
    for (const control of [model, image, embedding, test, save]) await expect(control).toBeDisabled();
    await expect(page.getByRole("button", { name: "停止检查" })).toBeEnabled();
    // Settings links can align an item near the end of a tall section.
    // Only the section may scroll, even while the disclosure changes size.
    await save.evaluate(button => button.scrollIntoView({ block: "start", behavior: "instant" }));
    await expect(page.locator(".settings-window-close")).toBeInViewport();
    await expect(page.locator(".settings-window-title")).toBeInViewport();
    const disclosure = page.getByText("分项测试", { exact: true });
    await disclosure.click();
    await expect(page.locator("summary").filter({ has: disclosure })).toContainText("编辑示例图 · 检查中");
    await expect(page.getByRole("button", { name: "停止检查" })).toBeHidden();
    await disclosure.click();
    await expect(page.getByRole("button", { name: "停止检查" })).toBeInViewport();
    await expect(page.locator(".settings-window-close")).toBeInViewport();
    await page.screenshot({ path: info.outputPath("gateway-modes.png") });
  } finally { finish(); }
  await expect(page.getByText("temporary-busy", { exact: true })).toBeVisible();
  await expect(page.getByText(/已保留上次验证结果/)).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").gatewayChange?.draft))
    .toMatchObject({ modelId: "new-model", imageModelId: "image-1", imageEditing: true, modelChecks: savedGateway.modelChecks });
});

test("large gateway catalogs support keyboard search and bounded pages without changing the model on dismissal", async ({ page, app }) => {
  await desktopBridge(page, [savedGateway]);
  await openWorkspace(page, app.origin);
  const models = Array.from({ length: 2048 }, (_, index) => "offline-" + index);
  models.push("Vision-First", "Vision-Second");
  await page.route("**/api/models/gateway", route => route.fulfill({ json: { models } }));
  await page.goto(app.origin + "/chat?settings=services");
  await page.getByRole("button", { name: "获取模型", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "从目录选择模型", exact: true });
  const input = page.getByLabel("模型 ID", { exact: true });
  const search = page.getByRole("combobox", { name: "搜索模型目录" });
  const options = page.getByRole("listbox", { name: "从目录选择模型" }).getByRole("option");
  await picker.press("ArrowDown");
  await expect(search).toBeFocused();
  const visible = await options.count();
  expect(visible).toBeGreaterThan(0);
  expect(visible).toBeLessThan(models.length);
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(options.filter({ hasText: /^offline-0$/ })).toHaveCount(0);
  await expect(options.filter({ hasText: new RegExp("^offline-" + visible + "$") })).toBeVisible();
  await search.fill("absent-model");
  await expect(page.getByText("没有匹配的模型", { exact: true })).toBeVisible();
  await search.press("Enter");
  await search.press("Escape");
  await expect(input).toHaveValue("same-model");
  await picker.click();
  await expect(search).toHaveValue("");
  await search.fill("VISION");
  await expect(options).toHaveCount(2);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(input).toHaveValue("Vision-Second");
  await picker.click();
  await expect(page.getByRole("option", { selected: true })).toHaveText("Vision-Second");
  await search.press("Escape");
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
});

test("switching connections cancels a paid check and late results cannot overwrite a newer draft", async ({ page, app }) => {
  const gateways = Array.from({ length: 40 }, (_, index): GatewayView => ({
    ...savedGateway, id: "gateway-80000000-0000-4000-a000-" + String(index).padStart(12, "0") as GatewayView["id"],
    baseURL: "https://edge-" + index + ".example/v1", name: "Gateway " + index + " " + "x".repeat(60),
  }));
  await desktopBridge(page, [savedGateway, ...gateways]);
  await page.addInitScript(() => {
    // Deliberately deliver the body after cancellation, as if it had already
    // reached the renderer while the next provider was being opened.
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (url !== "/api/models/gateway") return fetchOriginal(url, options);
      const { draft } = JSON.parse(String(options?.body));
      if (draft.modelId !== "old-check") return Promise.resolve(Response.json({
        checks: { basic: true, stream: true, tools: true, result: true, image: true },
      }));
      return new Promise<Response>(resolve => {
        options!.signal!.addEventListener("abort", () => sessionStorage.setItem("aborted-check", "1"), { once: true });
        window.addEventListener("finish-old-check", () => resolve(Response.json({
          checks: { basic: false, stream: false, tools: false, result: false, image: false },
        })), { once: true });
      });
    };
  });
  await openWorkspace(page, app.origin);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.origin + "/chat?settings=services");
  const picker = page.getByRole("button", { name: "服务商", exact: true });
  const search = page.getByRole("combobox", { name: "搜索服务商" });
  await expect(picker).toContainText("Team");
  const model = page.getByLabel("模型 ID", { exact: true });
  const testModel = page.getByRole("button", { name: "测试模型能力", exact: true });
  const start = page.getByRole("button", { name: "开始测试", exact: true });
  await model.fill("old-check");
  await testModel.click();
  await start.click();
  await expect(page.getByRole("button", { name: "停止检查" })).toBeVisible();
  await picker.click();
  const list = page.getByRole("listbox", { name: "服务商" });
  await expect(list.getByRole("option", { name: /Gateway/ })).toHaveCount(gateways.length);
  expect(await list.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
  await search.fill("edge-39.example");
  await search.press("Enter");
  await expect(picker).toContainText("Gateway 39");
  await expect(model).toBeDisabled();
  expect(await page.evaluate(() => sessionStorage.getItem("aborted-check"))).toBe("1");
  expect(await page.locator("#service-keys").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.getByRole("button", { name: /Team.*待保存/ }).click();
  await expect(model).toHaveValue("old-check");
  await model.fill("new-check");
  await testModel.click();
  await start.click();
  const status = page.getByRole("status").filter({ hasText: "结果回传" });
  await expect(status).toContainText(/基础对话\s*通过/);
  await page.evaluate(() => window.dispatchEvent(new Event("finish-old-check")));
  await expect(model).toHaveValue("new-check");
  await expect(status).toContainText(/基础对话\s*通过/);
  await model.fill("same-model");
  await expect(status).toContainText(/图片输入\s*未验证/);
  await expect(status).toContainText(/工具调用\s*通过/);
  await model.fill("new-check");
  await expect(status).toContainText(/图片输入\s*通过/);
  await model.fill("manual-chat");
  await expect(status).toContainText(/基础对话\s*未验证/);
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").gatewayChange)).toEqual({
    action: "save", draft: {
      id: savedGateway.id, revision: savedGateway.revision, name: savedGateway.name, protocol: "responses",
      baseURL: savedGateway.baseURL, modelId: "manual-chat",
      modelChecks: [...savedGateway.modelChecks!, { modelId: "new-check", checks: { basic: true, stream: true, tools: true, result: true, image: true } }],
    },
  });
});

test("changing the destination requires a fresh key and deletion identifies only affected models and defaults", async ({ page, app }) => {
  await desktopBridge(page, [savedGateway]);
  await openWorkspace(page, app.origin);
  await page.route("**/api/models", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const ref = { providerId: savedGateway.id, modelId: "same-model" };
    body.data.library = [
      { ...ref, name: "Team chat", modes: ["chat"] },
      { ...ref, providerId: "openai", name: "Other account", modes: ["chat"] },
    ];
    body.data.chat.model = ref;
    await route.fulfill({ response, json: body });
  });
  await page.goto(app.origin + "/chat?settings=services");
  const key = page.getByLabel("API Key", { exact: true });
  const catalog = page.getByRole("button", { name: "获取模型", exact: true });
  const save = { name: "保存并重启本地服务", exact: true };
  await expect(key).toHaveValue("");
  await expect(catalog).toBeEnabled();
  await key.fill("offline-old");
  const viewModels = page.getByRole("button", { name: "查看模型", exact: true });
  await expect(viewModels).toBeEnabled();
  await page.getByLabel("Base URL", { exact: true }).fill("https://new.example/v1");
  await expect(viewModels).toBeDisabled();
  await expect(key).toHaveValue("");
  await expect(catalog).toBeDisabled();
  await expect(page.getByRole("button", save)).toBeDisabled();
  await key.fill("offline-new");
  await page.getByRole("combobox", { name: "协议" }).click();
  await page.getByRole("option", { name: /Messages/ }).click();
  await expect(page.getByText("https://new.example/v1/messages", { exact: true })).toBeVisible();
  await expect(page.getByText("图像与嵌入模型（可选）", { exact: true })).toHaveCount(0);
  await expect(key).toHaveValue("");
  await expect(catalog).toBeDisabled();
  await key.fill("offline-messages");
  await page.getByRole("button", save).click();
  const replacement = page.getByRole("alertdialog", { name: "替换连接？" });
  await expect(replacement).toContainText("Team chat");
  await expect(replacement).toContainText("默认模型");
  await replacement.getByRole("button", { name: "取消" }).click();
  await expect(key).toHaveValue("offline-messages");
  await page.getByRole("checkbox", { name: "删除此连接" }).check();
  await page.getByRole("button", save).click();
  const deletion = page.getByRole("alertdialog", { name: "删除连接？" });
  await expect(deletion).toContainText("Team chat · same-model");
  await expect(deletion).toContainText("默认模型");
  await expect(deletion).not.toContainText("Other account");
  // Keep the retiring layer on screen. A quick second click must neither
  // confirm the old action nor reach the unsaved settings behind it.
  const exit = await page.addStyleTag({ content: `
    .alert-dialog-content[data-state="closed"], .alert-dialog-overlay[data-state="closed"] {
      animation-play-state: paused !important;
    }` });
  await deletion.getByRole("button", { name: "取消" }).click();
  const closing = page.locator('.alert-dialog-content[data-state="closed"]');
  await expect(closing).toBeVisible();
  await expect(page.locator(".settings-window")).toHaveCSS("pointer-events", "auto");
  const action = await closing.locator('[data-variant="destructive"]').boundingBox();
  expect(action).not.toBeNull();
  await page.mouse.click(action!.x + action!.width / 2, action!.y + action!.height / 2);
  await expect(page.locator('.alert-dialog-content[data-state="open"]')).toHaveCount(0);
  await exit.evaluate(style => style.parentNode?.removeChild(style));
  await expect(page.locator(".alert-dialog-content")).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "删除此连接" })).toBeChecked();
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
  await page.getByRole("button", save).click();
  await deletion.getByRole("button", save).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input") ?? "{}").gatewayChange)).toEqual({
    action: "delete", id: savedGateway.id, revision: savedGateway.revision,
  });
});

for (const entry of [
  { id: "openai", provider: "OpenAI", modes: ["聊天", "图片生成", "嵌入"], modelId: "gpt-5.4" },
  { id: "anthropic", provider: "Anthropic", modes: ["聊天"], modelId: "claude-sonnet-4-6" },
]) test(`${entry.provider} offers its supported modes and recovers from a failed catalog load`, async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.route("**/api/models", async route => {
    const response = await route.fetch();
    const body = await response.json();
    for (const provider of body.providers) provider.configured = provider.providerId === entry.id;
    await route.fulfill({ response, json: body });
  });
  const requests: string[] = [];
  await page.route("**/api/models/catalog**", route => {
    const req = route.request();
    requests.push(req.method());
    if (req.method() === "GET") {
      expect(new URL(req.url()).searchParams.get("providerId")).toBe(entry.id);
      return route.fulfill({ status: 503, json: { error: { message: "catalog-unreachable" } } });
    }
    expect(req.postDataJSON()).toEqual({ providerId: entry.id, mode: "chat" });
    const model = { providerId: entry.id, modelId: entry.modelId, name: entry.modelId, description: "", modes: ["chat"],
      supportsTools: true, supportsImageInput: true, contextLength: 1050000, pricing: {} };
    return route.fulfill({ json: { catalogs: { [entry.id]: { chat: { source: "live", models: [model], skipped: 0 } } } } });
  });
  await page.goto(app.origin + "/chat?settings=models");
  const catalog = page.locator("#model-catalog");
  await expect(catalog.getByRole("button", { name: "服务商" })).toContainText(entry.provider);
  await expect(catalog.getByRole("tab")).toHaveCount(entry.modes.length);
  for (const mode of entry.modes) await expect(catalog.getByRole("tab", { name: mode, exact: true })).toBeVisible();
  await expect(catalog.getByText(/目录暂不可用/)).toBeVisible();
  await catalog.getByRole("button", { name: "刷新当前目录" }).click();
  const row = catalog.getByRole("listitem").filter({ hasText: entry.modelId });
  await expect(row).toBeVisible();
  expect((await row.innerText()).split(entry.modelId)).toHaveLength(2);
  await expect(catalog.getByText(/目录暂不可用/)).toHaveCount(0);
  expect(requests).toEqual(["GET", "POST"]);
});

test("compact settings preserve unsaved fields across tabs and keep connection options reachable", async ({ page, app }, info) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/settings`);
  const key = page.getByLabel("OpenRouter API Key", { exact: true });
  await expect(key).toHaveValue("");
  await key.fill("local-ui-fixture");
  const connection = page.getByText("连接与站点选项", { exact: false });
  await expect(page.getByLabel("出站代理 URL", { exact: true })).toBeHidden();
  await connection.click();
  await page.getByLabel("出站代理 URL", { exact: true }).fill("http://127.0.0.1:7897");
  const secureDns = page.getByRole("checkbox", { name: "代理虚拟地址回查", exact: true });
  await expect(secureDns).not.toBeChecked();
  await expect(secureDns).toHaveAccessibleDescription(/只解析到代理虚拟地址.*Cloudflare.*默认关闭/);
  // The full-width text leads and the checkbox sits at the end of the row.
  const hint = page.locator("#web-fake-ip-doh-hint");
  const [box, hintBox, rowBox] = await Promise.all([secureDns.boundingBox(), hint.boundingBox(), secureDns.locator("xpath=..").boundingBox()]);
  expect(hintBox!.x + hintBox!.width).toBeLessThan(box!.x);
  expect(hintBox!.width).toBeGreaterThan(rowBox!.width * 0.8);
  // Kept to a line or two in a wide window.
  expect(hintBox!.height).toBeLessThanOrEqual(2 * 20 + 2);
  // Operable from the keyboard.
  await secureDns.focus();
  await page.keyboard.press("Space");
  await expect(secureDns).toBeChecked();
  await page.keyboard.press("Space");
  await expect(secureDns).not.toBeChecked();
  await secureDns.check();
  await page.getByRole("tab", { name: "应用偏好", exact: true }).click();
  await expect(page.getByRole("heading", { name: "关闭窗口时", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
  await expect(key).toHaveValue("local-ui-fixture");
  await expect(secureDns).toBeChecked();
  await page.getByRole("checkbox", { name: "删除已保存的 OpenRouter 密钥", exact: true }).check();
  await expect(key).toBeDisabled();
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  const deletion = page.getByRole("alertdialog", { name: "删除已保存的密钥？" });
  await expect(deletion).toContainText("OpenRouter");
  await deletion.getByRole("button", { name: "取消", exact: true }).click();
  await expect(deletion).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("desktop-settings-input"))).toBeNull();
  await expect(key).toBeDisabled();
  await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await deletion.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect(deletion).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-settings-input")!))).toMatchObject({ clearOpenrouterApiKey: true, openrouterApiKey: "", outboundProxyUrl: "http://127.0.0.1:7897", webFakeIpDoh: true, openrouterSiteName: "RiA", deepseekApiKey: "" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Narrow too, the box stays beside its title, and the explanation wraps inside the row.
    const [narrowBox, narrowHint] = await Promise.all([secureDns.boundingBox(), hint.boundingBox()]);
    expect(narrowHint!.x + narrowHint!.width).toBeLessThan(narrowBox!.x);
    expect(narrowBox!.x + narrowBox!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`), fullPage: true });
  }
});

test("service restarts respect other settings drafts and a delayed refusal keeps the service form", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat?settings=backups`);
  const days = page.getByLabel("保留天数", { exact: true });
  await days.fill("47");
  await page.evaluate(() => {
    const bridge = window.riaDesktop!;
    bridge.restartService = async () => { sessionStorage.setItem("restarted", "1"); };
    bridge.saveSettings = () => new Promise((_resolve, reject) => {
      window.addEventListener("refuse-save", () => reject(new Error("Service busy")), { once: true });
    });
  });
  const services = page.getByRole("tab", { name: "API 密钥", exact: true });
  await services.click();
  await page.getByRole("button", { name: "重启本地服务", exact: true }).click();
  const warning = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
  await expect(warning).toContainText("其他设置页");
  await warning.getByRole("button", { name: "取消", exact: true }).click();
  expect(await page.evaluate(() => sessionStorage.getItem("restarted"))).toBeNull();
  await page.getByText("连接与站点选项", { exact: false }).click();
  const site = page.getByLabel("OpenRouter 站点名称", { exact: true });
  await site.fill("My site");
  const save = { name: "保存并重启本地服务", exact: true };
  await page.getByRole("button", save).click();
  await warning.getByRole("button", save).click();
  const close = page.getByRole("button", { name: "关闭设置", exact: true });
  await expect(close).toBeDisabled();
  await page.getByRole("tab", { name: "备份与恢复" }).click();
  await expect(days).toHaveValue("47");
  await page.evaluate(() => window.dispatchEvent(new Event("refuse-save")));
  await expect(close).toBeEnabled();
  await services.click();
  await expect(site).toHaveValue("My site");
  await expect(page.getByText("Service busy", { exact: true })).toBeVisible();
});

test("a pending hotkey change blocks service restart and survives a failed save on another tab", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat?settings=application`);
  await page.evaluate(() => {
    const bridge = window.riaDesktop!;
    bridge.restartService = async () => {};
    bridge.setGlobalHotkey = () => new Promise((_resolve, reject) => {
      window.addEventListener("refuse-hotkey", () => reject(new Error("Unavailable")), { once: true });
    });
  });
  const hotkey = page.getByLabel("快捷键组合", { exact: true });
  await expect(hotkey).toHaveValue("Control+Shift+Space");
  await hotkey.fill("Control+Shift+Y");
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(hotkey).toBeDisabled();
  await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
  const restart = page.getByRole("button", { name: "重启本地服务", exact: true });
  await expect(page.getByLabel("OpenRouter API Key", { exact: true })).toBeEnabled();
  await expect(restart).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("refuse-hotkey")));
  await restart.click();
  const warning = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
  await warning.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("tab", { name: "应用偏好", exact: true }).click();
  await expect(hotkey).toHaveValue("Control+Shift+Y");
  await expect(hotkey).toBeEnabled();
});

test("an unreadable model configuration reports unknown readiness while secret settings remain usable", async ({ page, app }) => {
  await desktopBridge(page);
  await openWorkspace(page, app.origin);
  await page.route("**/api/models", route => route.fulfill({ status: 503, json: { error: { message: "无法读取模型偏好" } } }));
  await page.goto(`${app.origin}/settings`);
  await expect(page.getByRole("list", { name: "配置进度", exact: true }).getByRole("listitem").nth(2)).toHaveAttribute("data-complete", "unknown");
  await expect(page.getByLabel("OpenRouter API Key", { exact: true })).toBeEnabled();
});


for (const theme of ["dark", "light"] as const) {
  test(`settings sections remain usable in ${theme} theme`, async ({ page, app }, testInfo) => {
    await desktopBridge(page);
    await page.emulateMedia({ reducedMotion: theme === "light" ? "reduce" : "no-preference" });
    await page.setViewportSize({ width: 1440, height: 1000 });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openWorkspace(page, app.origin);
    if (theme === "light") await useLightTheme(page);
    await page.goto(`${app.origin}/settings`);
    await page.getByRole("tab", { name: "自动化与通知", exact: true }).click();
    // Tasks are made and kept on their own page; this tab holds the review and the reminders.
    await expect(page.getByRole("heading", { name: "定时任务", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "提醒中心", exact: true })).toBeVisible();
    const review = page.getByRole("region", { name: "本地事实回顾", exact: true });
    await expect(review.getByRole("button", { name: "查看事实回顾", exact: true })).toBeEnabled();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
      for (const tab of ["API 密钥", "应用偏好", "自动化与通知", "工作区权限"]) {
        await page.getByRole("tab", { name: tab, exact: true }).click();
        await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        if (theme === "light") await expect(page.getByRole("tabpanel", { name: tab, exact: true })).toHaveCSS("animation-name", "none");
        await page.locator(".workspace-content").evaluate(element => element.scrollTop = 0);
        await page.screenshot({ path: testInfo.outputPath(`settings-${theme}-${width}-${tab}.png`), fullPage: true, animations: "disabled" });
      }
    }
    expect(app.readRows("SELECT count(*) AS count FROM model_requests")[0]).toMatchObject({ count: 0 });
    expect(errors).toEqual([]);
  });
}

test("choosing to keep running in the tray only saves the choice: the window is not shown again or reloaded", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const settings = { hasOpenrouterApiKey: true, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "", windowBounds: null };
    const calls: string[] = [];
    (window as unknown as { bridgeCalls: string[] }).bridgeCalls = calls;
    // Showing the window again is what made it flash; it is kept here only so such a call would be seen.
    Object.defineProperty(window, "riaDesktop", { value: {
      showFromTray: async () => { calls.push("showFromTray"); return { shown: true }; },
      getSettings: async () => { calls.push("getSettings"); return settings; },
      getRuntimeInfo: async () => { calls.push("getRuntimeInfo"); return { appVersion: "0.1.22", packaged: false, dataDirectory: "fixture/data", mediaDirectory: "fixture/media", logFile: "fixture/log" }; },
      saveSettings: async (input: { closeBehaviour?: "quit" | "tray" }) => { calls.push("saveSettings"); if (input.closeBehaviour) settings.closeBehaviour = input.closeBehaviour; return { settings, restarting: false }; },
    } });
  });
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat?settings=application`);
  await page.evaluate(() => { (window as unknown as { sameDocument: boolean }).sameDocument = true; });
  const choice = page.getByRole("radio", { name: "继续在托盘运行", exact: true });
  await choice.click();
  await expect(choice).toBeChecked();
  const calls = await page.evaluate(() => (window as unknown as { bridgeCalls: string[] }).bridgeCalls);
  expect(calls.filter(name => name === "saveSettings")).toHaveLength(1);
  expect(calls.slice(calls.lastIndexOf("saveSettings") + 1)).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);
  expect(errors).toEqual([]);
});

test("diagnostics copy where the data, cache and log really are; the API keys page no longer lists paths", async ({ page, app }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => {
    const settings = { hasOpenrouterApiKey: true, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "", windowBounds: null };
    (window as unknown as { logsOpened: number }).logsOpened = 0;
    Object.defineProperty(window, "riaDesktop", { value: {
      getSettings: async () => settings,
      getRuntimeInfo: async () => ({ appVersion: "0.1.22", packaged: true, platform: "win32", dataDirectory: "E:\RiA-Data", dataMoved: true, cacheDirectory: "E:\RiA-Cache", cacheSeparate: true, logFile: "E:\RiA-Data\logs\desktop.log", notificationsSupported: true }),
      saveSettings: async () => ({ settings, restarting: false }),
      openLogsFolder: async () => { (window as unknown as { logsOpened: number }).logsOpened++; return { opened: true }; },
    } });
  });
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat?settings=services`);
  const dialog = page.getByRole("dialog");
  // The disclosure is titled once; its contents no longer repeat the title or list paths.
  await expect(dialog.locator("summary").filter({ hasText: "本地安全" })).toHaveCount(1);
  await expect(dialog.getByRole("heading", { name: "本地安全" })).toHaveCount(0);
  await expect(dialog).not.toContainText("媒体目录");
  await expect(dialog).not.toContainText("数据目录");
  await dialog.getByRole("tab", { name: "应用偏好", exact: true }).click();
  const section = dialog.getByRole("region", { name: "诊断" }).or(dialog.locator(".settings-section").filter({ hasText: "诊断" })).first();
  await expect(section).toBeVisible();
  await section.getByRole("button", { name: "打开日志文件夹", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { logsOpened: number }).logsOpened)).toBe(1);
  await section.getByRole("button", { name: "复制诊断信息", exact: true }).click();
  await expect(page.getByText("诊断信息已复制", { exact: true })).toBeVisible();
  // The system clipboard on Windows hands lines back with CRLF.
  const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
  expect(copied).toBe(["RiA 0.1.22 · 安装版 · win32", "数据：E:\RiA-Data（已从默认位置移出）", "缓存：E:\RiA-Cache（单独位置）", "日志：E:\RiA-Data\logs\desktop.log"].join("\n"));
});
