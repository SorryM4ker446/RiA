import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { providerCredentials } from "../../electron/model-providers";
import { desktopProviderTest as test } from "../helpers/desktop-provider-window";
import { browserApi, browserData } from "../helpers/browser-api";

async function checkBuiltInKeyDraft(page: Page) {
  const calls: { action: string; key?: string }[] = [];
  await page.route("**/api/models/gateway", route => {
    const { action, draft } = route.request().postDataJSON();
    calls.push({ action, key: draft.apiKey });
    return route.fulfill({ json: { models: ["gpt-5.4"] } });
  });
  const key = page.getByLabel("OpenAI API Key", { exact: true });
  const catalog = page.getByRole("button", { name: "获取模型", exact: true });
  const check = page.getByRole("button", { name: "测试模型能力", exact: true });
  const save = page.getByRole("button", { name: "保存并重启本地服务", exact: true });
  const result = page.getByText("匹配到 1 个模型", { exact: true });
  await page.getByText("分项测试", { exact: true }).click();
  await page.getByLabel("模型 ID", { exact: true }).fill("gpt-5.4");
  await key.fill("   offline-replacement  ");
  await catalog.click();
  await expect(result).toBeVisible();
  for (const invalid of ["   ", "a".repeat(4097)]) {
    await key.fill(invalid);
    await expect(key).toHaveAttribute("aria-invalid", "true");
    await expect(result).toHaveCount(0);
    await expect(catalog).toBeDisabled();
    await expect(check).toBeDisabled();
    await expect(save).toBeDisabled();
  }
  // Removing the draft explicitly restores tests against the stored account.
  await key.fill("");
  await expect(check).toBeEnabled();
  await catalog.click();
  await expect(result).toBeVisible();
  expect(calls).toEqual([{ action: "catalog", key: "offline-replacement" }, { action: "catalog", key: undefined }]);

  await key.fill("not a token");
  await page.getByRole("button", { name: "服务商", exact: true }).click();
  await page.getByRole("option", { name: /Anthropic/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "OpenAI" })).toContainText("4096");
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "OpenAI · 待保存" }).click();
  await key.fill("");
}

for (const scenario of [
  ...providerCredentials.map(field => ({ name: `only ${field.displayName}`, configured: [field.id] })),
  { name: "two providers and an independent deletion", configured: ["openai", "anthropic"] },
]) test(`desktop startup, key settings and the service agree with ${scenario.name} @desktop`, async ({ providerWindow }) => {
  const { data, settingsFile, launch } = providerWindow;
  const keys = Object.fromEntries(providerCredentials.map(field => [field.id, `offline-${field.id}-fixture`]));
  const picker = (page: Page) => page.getByRole("button", { name: "服务商", exact: true });
  const providerOption = (page: Page, name: string) => page.getByRole("option").filter({ has: page.getByText(name, { exact: true }) });

  async function select(page: Page, name: string) {
    await picker(page).click();
    await providerOption(page, name).click();
    await expect(page.getByLabel(name + " API Key", { exact: true })).toHaveValue("");
  }

  async function check(page: Page, expected: string[]) {
    const readiness = page.getByRole("list", { name: "配置进度" }).getByRole("listitem").filter({ hasText: "配置服务商" });
    await expect(readiness).toHaveAttribute("data-complete", String(expected.length > 0));
    const settings = await page.evaluate(() => window.riaDesktop!.getSettings());
    const providers = await page.evaluate(async () => (await (await fetch("/api/models")).json()).providers);
    const first = providerCredentials.find(item => expected.includes(item.id)) ?? providerCredentials[0];
    await expect(picker(page)).toContainText(first.displayName);
    await expect(page.locator("#service-keys input[type=password]")).toHaveCount(1);
    await expect(page.getByLabel(first.displayName + " API Key", { exact: true })).toHaveValue("");
    await expect(page.getByRole("checkbox", { name: "删除已保存的 " + first.displayName + " 密钥" })).toHaveCount(expected.length ? 1 : 0);
    await expect(page.getByRole("button", { name: "查看模型", exact: true })).toHaveCount(expected.length ? 1 : 0);
    await picker(page).click();
    await expect(page.getByRole("option", { selected: true })).toContainText(first.displayName);
    for (const field of providerCredentials) {
      const configured = expected.includes(field.id);
      expect(settings[field.configured]).toBe(configured);
      expect(providers).toContainEqual({ providerId: field.id, displayName: field.displayName, configured });
      const option = providerOption(page, field.displayName);
      await expect(option).toContainText(configured ? "已配置" : "未配置");
      await expect(option).toHaveAttribute("aria-selected", String(field.id === first.id));
      expect(settings).not.toHaveProperty(field.stored);
      expect(settings).not.toHaveProperty(field.input);
    }
    await page.keyboard.press("Escape");
    await expect(picker(page)).toBeFocused();
    for (const key of Object.values(keys)) {
      expect(JSON.stringify({ settings, providers })).not.toContain(key);
      expect(readFileSync(settingsFile, "utf8")).not.toContain(key);
      expect(readFileSync(join(data, "logs", "desktop.log"), "utf8")).not.toContain(key);
    }
  }

  async function save(page: Page, expected: string[], removing = false) {
    await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
    if (removing) {
      const warning = page.getByRole("alertdialog", { name: "删除已保存的密钥？" });
      await expect(warning).toContainText("OpenAI");
      await expect(warning).not.toContainText("Anthropic");
      await warning.getByRole("button", { name: "保存并重启本地服务" }).click();
    }
    await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
    await check(page, expected);
  }

  await launch(async page => {
    await expect(page.getByText(/首次使用请至少配置/)).toBeVisible();
    await check(page, []);
    for (const id of scenario.configured) {
      const { displayName } = providerCredentials.find(field => field.id === id)!;
      await select(page, displayName);
      await page.getByLabel(displayName + " API Key", { exact: true }).fill(keys[id]);
    }
    if (scenario.configured.length > 1) {
      await page.getByRole("button", { name: "OpenAI · 待保存" }).click();
      await expect(page.getByLabel("OpenAI API Key", { exact: true })).toHaveValue(keys.openai);
    }
    await save(page, scenario.configured);
  });
  await launch(async page => {
    await expect(page).toHaveURL(/\/chat$/);
    await page.goto(new URL("/chat?settings=services", page.url()).href);
    await check(page, scenario.configured);
    if (scenario.configured.length === 1) return;
    await checkBuiltInKeyDraft(page);
    await page.getByRole("checkbox", { name: "删除已保存的 OpenAI 密钥" }).check();
    await select(page, "Anthropic");
    await expect(page.getByRole("button", { name: "OpenAI · 待删除" })).toBeVisible();
    await save(page, ["anthropic"], true);
  });
});

test("replacing a gateway key refreshes only its directory and keeps tests tied to the new key @desktop", async ({ providerWindow }) => {
  const keys = ["offline-initial", "offline-second", "offline-third"];
  const calls: { method?: string; path?: string; account: number }[] = [];
  const server = createServer((request, response) => {
    const account = keys.findIndex(key => request.headers.authorization === "Bearer " + key);
    calls.push({ method: request.method, path: request.url, account });
    response.setHeader("Content-Type", "application/json");
    if (account === 1) response.writeHead(503).end("{}");
    else response.end(JSON.stringify({ data: [{ id: "chat" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    await providerWindow.launch(async page => {
      const probes: number[] = [];
      await page.route("**/api/models/gateway", route => {
        const { action, draft } = route.request().postDataJSON();
        expect(action).toBe("test");
        probes.push(keys.indexOf(draft.apiKey));
        return route.fulfill({ json: { checks: { basic: true, stream: true, tools: true, result: true, image: true } } });
      });
      const save = page.locator("#service-keys").getByRole("button", { name: "保存并重启本地服务", exact: true });
      const key = page.getByLabel("API Key", { exact: true });
      const status = page.getByRole("status").filter({ hasText: "结果回传" });
      async function testModel() {
        await page.getByRole("button", { name: "测试模型能力", exact: true }).click();
        await page.getByRole("button", { name: "开始测试", exact: true }).click();
        await expect(status).toContainText(/工具调用\s*通过/);
      }
      async function restart() {
        await Promise.all([page.waitForEvent("framenavigated", frame => frame === page.mainFrame() && frame.url().includes("saved=1")), save.click()]);
        await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
        await expect(key).toHaveValue("");
        expect(new URL(page.url()).searchParams.has("refresh")).toBe(false);
      }
      async function leaveDuringRestartRead() {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        await page.route("**/api/models", async route => { await gate; await route.continue(); });
        try {
          await Promise.all([page.waitForRequest("**/api/models"), restart()]);
          await page.getByRole("tab", { name: "应用偏好", exact: true }).click();
          await expect(key).toHaveCount(0);
        } finally {
          release();
          await page.unroute("**/api/models");
        }
      }
      await page.getByRole("button", { name: "服务商", exact: true }).click();
      await page.getByRole("button", { name: "添加连接" }).click();
      await page.getByLabel("连接名称", { exact: true }).fill("Team");
      await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:" + address.port + "/v1");
      await key.fill(keys[0]);
      await page.getByLabel("模型 ID", { exact: true }).fill("chat");
      await testModel();
      await restart();
      const providerId = await page.evaluate(async () => (await window.riaDesktop!.getSettings()).gateways![0].id);
      const model = { providerId, modelId: "chat" };
      expect((await browserApi(page, "/api/models/library", "POST", { action: "add", model })).status).toBe(200);
      await key.fill(keys[0]);
      await save.click();
      await expect(page.getByText("设置已保存，运行配置未改变，无需重启。", { exact: true })).toBeVisible();
      await expect(status).toContainText(/工具调用\s*通过/);
      expect(calls).toEqual([]);
      for (const index of [1, 2]) {
        await key.fill(keys[index]);
        await expect(status).toContainText(/工具调用\s*未验证/);
        if (index === 2) await testModel();
        const [directory] = await Promise.all([
          page.waitForResponse(response => response.url().endsWith("/api/models/catalog") && response.request().method() === "POST"),
          index === 2 ? test.step("leave the service tab before the library read finishes", leaveDuringRestartRead) : restart(),
        ]);
        expect(directory.request().postDataJSON()).toEqual({ providerId, mode: "chat" });
        const data = await browserData(page, "/api/models");
        expect(data.chat.model).toEqual(model);
        expect(data.library).toMatchObject([{ ...model, supportsTools: index === 2 }]);
        expect(probes).toEqual(index === 1 ? [0] : [0, 2]);
        expect(calls).toEqual(Array.from({ length: index }, (_, position) => ({ method: "GET", path: "/v1/models", account: position + 1 })));
      }
      await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
      await expect(status).toContainText(/工具调用\s*通过/);
      await page.getByRole("button", { name: "清除本模型验证记录", exact: true }).click();
      await key.fill(keys[2]);
      await restart();
      await expect(status).toContainText(/工具调用\s*未验证/);
      expect(await page.evaluate(async () => (await window.riaDesktop!.getSettings()).gateways![0].modelChecks)).toBeUndefined();
      expect(probes).toEqual([0, 2]);
      expect(calls).toHaveLength(2);
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("a pending gateway image check belongs to the tested model and the original key @desktop", async ({ providerWindow }) => {
  await providerWindow.launch(async page => {
    const tested: string[] = [];
    await page.route("**/api/models/gateway", route => {
      const { action, draft } = route.request().postDataJSON();
      expect(action).toBe("edit");
      expect(draft).not.toHaveProperty("apiKey");
      tested.push(draft.imageModelId);
      return route.fulfill({ json: { passed: true } });
    });
    const key = page.getByLabel("API Key", { exact: true });
    const image = page.getByLabel("图像模型 ID", { exact: true });
    const edit = page.getByRole("button", { name: "编辑示例图", exact: true });
    const result = edit.locator("..").getByRole("status");
    async function save() {
      await Promise.all([
        page.waitForEvent("framenavigated", frame => frame === page.mainFrame() && frame.url().includes("saved=1")),
        page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click(),
      ]);
      await expect(key).toHaveValue("");
      return page.evaluate(async () => (await window.riaDesktop!.getSettings()).gateways![0]);
    }
    await page.getByRole("button", { name: "服务商", exact: true }).click();
    await page.getByRole("button", { name: "添加连接" }).click();
    await page.getByLabel("连接名称", { exact: true }).fill("Offline images");
    await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:1/v1");
    await key.fill("offline-original");
    await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
    await image.fill("old-image");
    await save();
    for (const [modelId, nextKey] of [["first-image", "offline-original"], ["second-image", "offline-replacement"]]) {
      await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
      await image.fill(modelId);
      await page.getByText("分项测试", { exact: true }).click();
      await expect(result).toHaveText("未验证");
      await edit.click();
      await page.getByRole("button", { name: "开始测试", exact: true }).click();
      await expect(result).toHaveText("通过");
      await image.fill("untested");
      await expect(result).toHaveText("未验证");
      await image.fill(modelId);
      await expect(result).toHaveText("通过");
      await key.fill(nextKey);
      await expect(result).toHaveText("未验证");
      const stored = await save();
      expect(stored.imageModelId).toBe(modelId);
      expect(stored.imageEditing).toBe(nextKey === "offline-original" ? true : undefined);
    }
    expect(tested).toEqual(["first-image", "second-image"]);
  });
});

test("OpenAI alone keeps independent chat, image and embedding selections across a desktop restart @desktop", async ({ providerWindow }) => {
  const { launch, data, settingsFile } = providerWindow;
  const providerId = "openai";
  const rows = [
    { mode: "chat", name: "聊天", modelId: "gpt-4.1" },
    { mode: "image", name: "图片生成", modelId: "gpt-image-1.5" },
    { mode: "embedding", name: "嵌入", modelId: "text-embedding-3-small" },
  ];
  await launch(async page => {
    await page.getByRole("button", { name: "服务商", exact: true }).click();
    await page.getByRole("option", { name: /OpenAI/ }).click();
    await page.getByLabel("OpenAI API Key", { exact: true }).fill("offline-fixture");
    await page.getByRole("button", { name: "保存并重启本地服务", exact: true }).click();
    await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
    // Seed only the provider's directory. Library writes, leases, settings
    // and the post-restart reads use the actual desktop service.
    const db = new DatabaseSync(join(data, "app.db"));
    try {
      const revision = createHash("sha256").update(JSON.parse(readFileSync(settingsFile, "utf8")).encryptedOpenaiApiKey).digest("hex");
      for (const { mode, modelId } of rows) {
        const models = [{ providerId, modelId, name: modelId, modes: [mode], outputs: [mode === "chat" ? "text" : mode],
          description: "", supportsImageInput: mode !== "embedding", endpointImageInput: mode === "image" || null,
          supportsTools: mode === "chat", contextLength: null, pricing: {} }];
        db.prepare("INSERT INTO model_catalog_snapshots (providerId,mode,models,fetchedAt) VALUES (?,?,?,?)")
          .run(providerId, mode, JSON.stringify({ revision, rows: models }), new Date().toISOString());
      }
    } finally { db.close(); }
    await page.getByRole("button", { name: "查看模型", exact: true }).click();
    const catalog = page.locator("#model-catalog");
    for (const { name, modelId } of rows) {
      await catalog.getByRole("tab", { name, exact: true }).click();
      const item = catalog.getByRole("listitem").filter({ hasText: modelId });
      await item.getByRole("button", { name: "添加", exact: true }).click();
      await expect(item.getByRole("button", { name: "已添加", exact: true })).toBeVisible();
    }
    await page.getByRole("combobox", { name: "嵌入模型", exact: true }).click();
    await page.getByRole("option", { name: "text-embedding-3-small" }).click();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/models") && r.request().method() === "PATCH"),
      page.getByRole("button", { name: "保存模型偏好" }).click(),
    ]);
    expect(response.ok()).toBe(true);
  });
  await launch(async page => {
    const { data } = await page.evaluate(async () => (await fetch("/api/models")).json());
    expect(data.library).toHaveLength(3);
    for (const { mode, modelId } of rows) {
      expect(mode === "embedding" ? data.embedding : data[mode].model).toEqual({ providerId, modelId });
    }
  });
});
