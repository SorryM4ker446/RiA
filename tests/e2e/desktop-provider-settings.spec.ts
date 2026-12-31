import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { providerCredentials } from "../../electron/model-providers";
import { desktopProviderTest as test } from "../helpers/desktop-provider-window";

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
    await page.getByRole("checkbox", { name: "删除已保存的 OpenAI 密钥" }).check();
    await select(page, "Anthropic");
    await expect(page.getByRole("button", { name: "OpenAI · 待删除" })).toBeVisible();
    await save(page, ["anthropic"], true);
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
