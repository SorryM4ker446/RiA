import { test as base, expect, type Page } from "@playwright/test";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels, fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { wordDocument } from "../helpers/document-fixtures";
import { settingsDialog } from "../helpers/settings";
import { toasts } from "../helpers/toast";
import { chatTitle } from "../helpers/chat-header";

// Each test starts from an empty installation with the offline model catalog.
const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => { const app = await startStandaloneServer({ modelFixture: true }); try { await runTest(app); } finally { await app.close(); } },
});
const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function desktopKeys(page: Page, state: "ready" | "damaged" | "locked" = "ready") {
  await page.addInitScript(state => {
    const damaged = state !== "ready";
    const settings = {
      hasOpenrouterApiKey: !damaged, hasDeepseekApiKey: false, hasOpenaiApiKey: false, hasAnthropicApiKey: false,
      encryptionAvailable: state !== "locked", outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "",
      unreadableKeys: damaged ? ["openai"] : [],
      gateways: damaged ? [{ id: "gateway-10000000-0000-4000-8000-000000000003", revision: "old", hasKey: false,
        name: "Studio", protocol: "responses", baseURL: "https://studio.example/v1" }] : [],
    };
    Object.defineProperty(window, "riaDesktop", { value: {
      getSettings: async () => settings,
      getRuntimeInfo: async () => ({ appVersion: "0.1.2", packaged: false, dataDirectory: "fixture/data", mediaDirectory: "fixture/media", logFile: "fixture/log" }),
      restartService: async () => sessionStorage.setItem("restart", "1"),
      saveSettings: async (input: unknown) => {
        sessionStorage.setItem("saved", JSON.stringify(input));
        return { settings, restarting: true };
      },
    } });
  }, state);
}

test("a pending model write survives a settings tab change and blocks restart until every queued write finishes", async ({ page, app }) => {
  await desktopKeys(page);
  await openWorkspace(page, app.origin);
  let add!: () => void, fail!: () => void;
  const first = new Promise<void>(resolve => { add = resolve; });
  const second = new Promise<void>(resolve => { fail = resolve; });
  const primary = "anthropic/claude-opus-4.6";
  const other = "google/gemini-3-flash-preview";
  const writes: string[] = [];
  await page.route("**/api/models/library", async route => {
    const { model } = route.request().postDataJSON();
    writes.push(model.modelId);
    if (model.modelId === primary) {
      await first;
      return route.continue();
    }
    await second;
    return route.fulfill({ status: 503, json: { error: { code: "INTERNAL_ERROR", message: "目录暂时无法写入" } } });
  });
  await page.goto(app.origin + "/chat?settings=models");
  const dialog = settingsDialog(page);
  const services = dialog.getByRole("tab", { name: "API 密钥", exact: true });
  const models = dialog.getByRole("tab", { name: "模型", exact: true });
  const row = (id: string) => dialog.locator("#model-catalog li").filter({ hasText: id });
  const restart = dialog.getByRole("button", { name: "重启本地服务", exact: true });
  try {
    await row(primary).getByRole("button", { name: "添加", exact: true }).click();
    await row(other).getByRole("button", { name: "添加", exact: true }).click();
    await services.click();
    await expect(restart).toBeDisabled();
    await models.click();
    for (const id of [primary, other]) await expect(row(id).getByRole("button", { name: "添加", exact: true })).toHaveAttribute("aria-busy", "true");
    add();
    await expect(row(primary).getByRole("button", { name: "已添加", exact: true })).toBeVisible();
    await expect.poll(() => writes).toEqual([primary, other]);
    await services.click();
    await expect(restart).toBeDisabled();
    await dialog.getByLabel("OpenRouter API Key", { exact: true }).fill("offline-draft");
    await expect(dialog.getByRole("button", { name: "保存并重启本地服务", exact: true })).toBeDisabled();
  } finally {
    add();
    fail();
  }
  await expect(toasts(page)).toContainText("目录暂时无法写入");
  await expect(dialog.getByRole("button", { name: "保存并重启本地服务", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("list", { name: "配置进度" })).toContainText("Claude Opus Offline");
  await models.click();
  await expect(row(other).getByRole("button", { name: "添加", exact: true })).toBeEnabled();
  await expect(dialog.getByLabel("聊天默认模型", { exact: true })).toContainText("Claude Opus Offline");
  await services.click();
  await expect(dialog.getByLabel("OpenRouter API Key", { exact: true })).toHaveValue("offline-draft");
  expect(await page.evaluate(() => [sessionStorage.getItem("restart"), sessionStorage.getItem("saved")])).toEqual([null, null]);
  await dialog.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("saved"))).not.toBeNull();
  await models.click();
  await expect(row(other).getByRole("button", { name: "添加", exact: true })).toBeDisabled();
});

test("a newly added default without its own provider key stays marked on narrow screens and links to that key", async ({ page, app }) => {
  await desktopKeys(page);
  await openWorkspace(page, app.origin);
  const ref = { providerId: "deepseek", modelId: "offline-chat" };
  const item = fixtureLibraryItem(ref.modelId, ["chat"], { ...ref, name: "Offline Chat" });
  let added = false;
  await page.route("**/api/models", async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.providers = [
      { providerId: "openrouter", displayName: "OpenRouter", configured: true },
      { providerId: "deepseek", displayName: "DeepSeek", configured: false },
    ];
    if (added) {
      body.data.library = [item];
      body.data.chat.model = ref;
      body.availability["deepseek:offline-chat"] = { state: "unconfigured", reason: null };
    }
    return route.fulfill({ response, json: body });
  });
  await page.route("**/api/models/catalog**", route => {
    const provider = new URL(route.request().url()).searchParams.get("providerId")!;
    return route.fulfill({ json: { catalogs: { [provider]: { chat: {
      source: "cache", models: provider === "deepseek" ? [item] : [], fetchedAt: null,
    } } } } });
  });
  await page.route("**/api/models/library", route => {
    expect(route.request().postDataJSON()).toEqual({ action: "add", model: ref });
    added = true;
    return route.fulfill({ json: { data: item, alreadyAdded: false, defaulted: ["chat"] } });
  });
  await page.goto(app.origin + "/chat?settings=models");
  const dialog = settingsDialog(page);
  const picker = dialog.getByRole("button", { name: "服务商", exact: true });
  await picker.click();
  await page.getByRole("option", { name: /DeepSeek/ }).click();
  await dialog.locator("#model-catalog").getByRole("button", { name: "添加", exact: true }).click();
  const libraryRow = dialog.locator("#model-library li").filter({ hasText: "Offline Chat" });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(libraryRow.getByText("未配置密钥", { exact: true })).toBeVisible();
    expect(await libraryRow.evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
  }
  await dialog.getByRole("tab", { name: "API 密钥", exact: true }).click();
  const progress = dialog.getByRole("list", { name: "配置进度" });
  const step = progress.getByRole("listitem").filter({ hasText: "设置默认模型" });
  await expect(step).toHaveAttribute("data-complete", "false");
  await expect(step).toContainText(/DeepSeek.*未配置密钥/);
  await expect(picker).toContainText("OpenRouter");
  await step.getByRole("link").click();
  await expect(dialog.getByLabel("DeepSeek API Key", { exact: true })).toBeEnabled();
  expect(app.providerCalls).toEqual([]);
});

test("unreadable saved credentials can be replaced or explicitly removed and are protected during a check", async ({ page, app }) => {
  await desktopKeys(page, "damaged");
  await openWorkspace(page, app.origin);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models/gateway", async route => {
    await gate;
    return route.fulfill({ json: { models: ["offline-chat"] } });
  });
  await page.goto(app.origin + "/chat?settings=services&welcome=1");
  const dialog = settingsDialog(page);
  const key = dialog.getByLabel("OpenAI API Key", { exact: true });
  const clear = dialog.getByRole("checkbox", { name: "删除已保存的 OpenAI 密钥" });
  const warning = dialog.getByText(/无法读取已保存的密钥/);
  await expect(warning).toBeVisible();
  await expect(dialog.getByText(/首次使用请至少配置/)).toHaveCount(0);
  await expect(clear).toBeEnabled();
  await key.fill("offline-replacement");
  await dialog.getByText("分项测试", { exact: true }).click();
  await dialog.getByRole("button", { name: "获取模型", exact: true }).click();
  try { await expect(clear).toBeDisabled(); } finally { release(); }
  await expect(clear).toBeEnabled();
  await clear.check();
  await expect(key).toBeDisabled();
  await dialog.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /Studio/ }).click();
  await expect(warning).toBeVisible();
  await expect(dialog.getByLabel("API Key", { exact: true })).toBeEnabled();
  await dialog.getByRole("checkbox", { name: "删除此连接" }).check();
  const submit = { name: "保存并重启本地服务", exact: true };
  await dialog.getByRole("button", submit).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("OpenAI");
  await expect(confirm).toContainText("Studio");
  await confirm.getByRole("button", submit).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("saved") ?? "null"))).toMatchObject({
    openaiApiKey: "", clearOpenaiApiKey: true,
    gatewayChange: { action: "delete", id: "gateway-10000000-0000-4000-8000-000000000003", revision: "old" },
  });
});

test("an unavailable system key store blocks replacement but allows explicitly confirmed deletions", async ({ page, app }) => {
  await desktopKeys(page, "locked");
  await openWorkspace(page, app.origin);
  await page.goto(app.origin + "/chat?settings=services");
  const dialog = settingsDialog(page);
  await expect(dialog.getByText("系统加密不可用", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("OpenAI API Key", { exact: true })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "删除已保存的 OpenAI 密钥" }).check();
  await dialog.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /Studio/ }).click();
  await expect(dialog.getByLabel("API Key", { exact: true })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "删除此连接" }).check();
  const submit = { name: "保存并重启本地服务", exact: true };
  await dialog.getByRole("button", submit).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("OpenAI");
  await expect(confirm).toContainText("Studio");
  await confirm.getByRole("button", { name: "取消" }).click();
  expect(await page.evaluate(() => sessionStorage.getItem("saved"))).toBeNull();
  await dialog.getByRole("checkbox", { name: "删除此连接" }).uncheck();
  await dialog.getByRole("button", submit).click();
  await expect(confirm).not.toContainText("Studio");
  await confirm.getByRole("button", submit).click();
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem("saved") ?? "null"));
  expect(saved).toMatchObject({ clearOpenaiApiKey: true, openaiApiKey: "" });
  expect(saved).not.toHaveProperty("gatewayChange");
});

test("model settings show the connection and model together at desktop and narrow widths", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const first = { providerId: "gateway-10000000-0000-4000-8000-000000000001", modelId: "gpt-6-luna" };
  const second = { ...first, providerId: "gateway-10000000-0000-4000-8000-000000000002" };
  const embedding = { ...first, modelId: "text-embedding-3-small" };
  const models = modelsRouteFixture([
    fixtureLibraryItem(first.modelId, ["chat"], { ...first, name: "研发团队 · gpt-6-luna" }),
    fixtureLibraryItem(second.modelId, ["chat"], { ...second, name: "设计团队 · gpt-6-luna" }),
    fixtureLibraryItem(embedding.modelId, ["embedding"], { ...embedding, name: "研发团队 · text-embedding-3-small" }),
  ]);
  Object.assign(models.data, { chat: { model: first, fallback: second }, embedding });
  await page.route("**/api/models", route => route.fulfill({ json: models }));
  await page.goto(app.origin + "/chat?settings=models");
  const choices = page.locator("#model-preferences");
  const tab = page.getByRole("tab", { name: "模型", exact: true });
  for (const width of [1240, 390]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(tab).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator(".settings-window-tabs")).toHaveAttribute("aria-orientation", width === 390 ? "horizontal" : "vertical");
    for (const [label, text] of [["聊天默认模型", "研发团队 · gpt-6-luna"], ["聊天备用模型", "设计团队 · gpt-6-luna"],
      ["嵌入模型", "研发团队 · text-embedding-3-small"]]) {
      const select = choices.getByRole("combobox", { name: label, exact: true });
      await expect(select).toHaveText(text);
      expect(await select.evaluate(el => {
        const fits = Array.from(el.querySelectorAll("span")).every(value =>
          value.scrollWidth <= value.clientWidth + 1 && value.scrollHeight <= value.clientHeight + 1);
        return fits && el.getBoundingClientRect().right <= window.innerWidth;
      }), label + " at " + width).toBe(true);
    }
  }
  await tab.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "用量", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute("aria-selected", "true");
});

test("a replaced gateway remains recognizable but cannot be selected from chat, commands, tasks or assistant templates", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const original = { providerId: "gateway-10000000-0000-4000-8000-000000000001", modelId: "shared" };
  const replacement = { ...original, providerId: "gateway-10000000-0000-4000-8000-000000000002" };
  const models = modelsRouteFixture([
    fixtureLibraryItem(original.modelId, ["chat"], { ...original, name: "Office · shared", unavailableModes: ["chat"], supportsTools: false }),
    fixtureLibraryItem(replacement.modelId, ["chat"], { ...replacement, name: "Office · shared" }),
  ]);
  await page.route("**/api/models", route => route.fulfill({ json: models }));
  const modelPreferences = { modelMode: "chat", selectedChatModel: original, selectedImageModel: null };
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "Saved model", modelPreferences })).body.data;
  await page.goto(app.origin + "/chat?conversationId=" + chat.id);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  const retired = page.getByRole("option", { name: /Office · shared.*连接已移除/ });
  const current = page.getByRole("option", { name: /Office · shared.*00000002/ });
  await expect(picker).toContainText("连接已移除");
  const notice = page.getByRole("status").filter({ hasText: /Office · shared.*00000001.*连接已移除/ });
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  await notice.getByRole("button", { name: "选择模型", exact: true }).click();
  await expect(retired).toBeDisabled();
  await expect(current).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(notice).toBeVisible();
  await picker.click();
  await expect(retired).toBeDisabled();
  await page.keyboard.press("Escape");
  const input = page.getByPlaceholder(/输入你的问题/);
  await input.fill("keep this draft");
  await input.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "先选择一个模型再发送" })).toBeVisible();
  await expect(input).toHaveValue("keep this draft");
  const endpoint = "/api/conversations/" + chat.id;
  expect((await browserData(page, endpoint)).modelPreferences).toEqual(modelPreferences);
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "命令面板", exact: true }).fill("Office");
  await expect(current).toBeVisible();
  await expect(page.getByRole("option", { name: /Office · shared/ })).toHaveCount(1);
  const saved = page.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === "PATCH");
  await current.click();
  expect((await saved).status()).toBe(200);
  expect((await browserData(page, endpoint)).modelPreferences.selectedChatModel).toEqual(replacement);
  await expect(input).toHaveValue("keep this draft");
  expect(app.providerCalls).toEqual([]);

  await page.goto(app.origin + "/tasks");
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  const task = page.getByRole("dialog", { name: "新建任务", exact: true });
  await task.getByRole("button", { name: "高级", exact: true }).click();
  await task.getByLabel("模型", { exact: true }).click();
  await expect(retired).toBeDisabled();
  await expect(current).toBeEnabled();
  await page.goto(app.origin + "/assistants");
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await page.getByLabel("绑定聊天模型").click();
  await expect(retired).toBeDisabled();
  await expect(current).toBeEnabled();
});

test("a conversation keeps its own model and sends with it after the service and browser reopen", async ({ page, browser, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const created = await browserApi(page, "/api/conversations", "POST", { title: "单独选择模型的会话" });
  expect(created.status).toBe(201);
  const chat = created.body.data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await expect(chatTitle(page)).toHaveText("单独选择模型的会话");
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  await expect(picker).toHaveText("Claude Opus Offline");
  await picker.click();
  const saved = page.waitForResponse(response => response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/conversations/${chat.id}`);
  await page.getByRole("option", { name: "Gemini Flash Offline", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(picker).toHaveText("Gemini Flash Offline");

  // A new browser context has no storage for the previous origin, just as
  // after the desktop service starts on a new port.
  await page.goto("about:blank");
  await app.restart();
  const reopened = await browser.newPage({ locale: "zh-CN" });
  try {
    await openWorkspace(reopened, app.origin);
    await reopened.goto(`${app.origin}/chat?conversationId=${chat.id}`);
    await expect(reopened.getByRole("combobox", { name: "选择模型", exact: true })).toHaveText("Gemini Flash Offline");
    expect((await browserData(reopened, "/api/models")).chat.model.modelId).toBe("anthropic/claude-opus-4.6");
    await reopened.getByPlaceholder(/输入你的问题/).fill("重启后继续");
    const answer = reopened.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/chat");
    await reopened.getByRole("button", { name: "发送", exact: true }).click();
    expect((await answer).headers()["x-model-id"]).toBe("google/gemini-3-flash-preview");
    await expect(reopened.getByText("离线回答：重启后继续", { exact: true })).toBeVisible();
  } finally {
    await reopened.close();
  }
});

test("with no model the chat says how to add one, and a model added in settings is offered without a reload", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/chat`);
  const hint = page.getByRole("status").filter({ hasText: "还没有可用的模型，添加一个就可以开始对话。" });
  await expect(hint).toBeVisible();
  const composer = page.getByPlaceholder(/输入你的问题/);
  await composer.fill("没有模型时的消息");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  // Nothing was requested, so nothing is reported as a failure.
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  await expect(composer).toHaveValue("没有模型时的消息");

  await hint.getByRole("button", { name: "添加模型", exact: true }).click();
  const dialog = settingsDialog(page);
  await expect(dialog.getByRole("tab", { name: "模型", exact: true })).toHaveAttribute("aria-selected", "true");
  const row = dialog.locator("li").filter({ hasText: "anthropic/claude-opus-4.6" });
  await row.getByRole("button", { name: "添加", exact: true }).click();
  await expect(toasts(page)).toContainText("已添加 anthropic/claude-opus-4.6，并设为默认模型。");
  expect((await browserData(page, "/api/models")).chat.model).toEqual({ providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The page underneath stayed mounted; it reads the new library and default.
  await expect(page.getByRole("combobox", { name: "选择模型", exact: true })).toContainText("Claude Opus Offline");
  await expect(hint).toBeHidden();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("离线回答：没有模型时的消息", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue("");
  expect(errors).toEqual([]);
});

test("a send without a chosen model asks for one, and the model menu leads to adding more", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page);
  // Models are in the library, but no default is chosen for new conversations.
  const settings = await browserData(page, "/api/models");
  expect((await browserApi(page, "/api/models", "PUT", { ...settings, chat: { model: null, fallback: null } })).status).toBe(200);
  await page.goto(`${app.origin}/chat`);
  const composer = page.getByPlaceholder(/输入你的问题/);
  await composer.fill("先选模型再发");
  await expect(page.getByRole("status").filter({ hasText: "还没有可用的模型" })).toHaveCount(0);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const hint = page.getByRole("status").filter({ hasText: "先选择一个模型再发送。" });
  await expect(hint).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);

  await hint.getByRole("button", { name: "选择模型", exact: true }).click();
  await expect(page.getByRole("option", { name: "添加模型…", exact: true })).toBeVisible();
  // "No model" is what the picker says, not an entry ticked in its list.
  await expect(page.getByRole("option", { name: "选择模型", exact: true })).toHaveCount(0);
  // The menu opens over the hint, so the hint's text gives way while it is open.
  // An open menu hides the page beneath it from the accessibility tree, so the
  // hint is found by its place rather than its role here.
  await expect(page.locator(".chat-dock-notice [role=status]")).toHaveCSS("opacity", "0");
  await page.getByRole("option", { name: "Gemini Flash Offline", exact: true }).click();
  await expect(hint).toBeHidden();
  await expect(composer).toHaveValue("先选模型再发");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("离线回答：先选模型再发", { exact: true })).toBeVisible();

  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  await picker.click();
  await page.getByRole("option", { name: "添加模型…", exact: true }).click();
  await expect(settingsDialog(page).getByRole("tab", { name: "模型", exact: true })).toHaveAttribute("aria-selected", "true");
  // The menu entry opens settings; it is never kept as the selected model.
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await expect(picker).toContainText("Gemini Flash Offline");
});

test("a send stopped by the composer explains why without calling it a failed request, in the current language", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", image: "google/gemini-3.1-flash-image-preview" });
  await page.goto(`${app.origin}/chat`);
  await page.getByPlaceholder(/输入你的问题/).fill("请分析这个附件。");
  // setInputFiles dispatches change even on a disabled input; wait until a person could pick a file.
  const attach = page.getByLabel("选择要上传的附件", { exact: true });
  await expect(attach).toBeEnabled();
  await attach.setInputFiles({ name: "说明.docx", mimeType: docxMime, buffer: await wordDocument("附件内容。") });
  await expect(page.getByRole("list", { name: "已添加的附件", exact: true }).getByText("说明.docx", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "聊天模式", exact: true }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const notice = page.getByRole("status").filter({ hasText: "PDF 和 Word 附件仅支持聊天模式，请移除文档或切回聊天模式。" });
  await expect(notice).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  await expect(page.getByPlaceholder(/描述你想生成的图片/)).toHaveValue("请分析这个附件。");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settingsDialog(page).getByRole("tab", { name: "应用偏好", exact: true }).click();
  await page.getByRole("combobox", { name: "界面语言", exact: true }).click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await page.getByRole("button", { name: "Close settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeHidden();
  const translated = page.getByRole("status").filter({ hasText: "PDF and Word attachments are supported only in chat mode. Remove documents or switch to chat." });
  await expect(translated).toBeVisible();
  // Dealing with the cause clears it: here, going back to chat mode.
  await page.getByRole("combobox", { name: "Image generation mode", exact: true }).click();
  await page.getByRole("option", { name: "Chat mode", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Chat mode", exact: true })).toBeVisible();
  await expect(translated).toBeHidden();
});
