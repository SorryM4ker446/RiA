import { expect, type Page } from "@playwright/test";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { browserApi, browserData } from "../helpers/browser-api";
import { desktopProviderTest } from "../helpers/desktop-provider-window";

type CatalogRequest = { method: string; path: string; accepted: boolean };
type Upstream = { origin: string; calls: CatalogRequest[]; release: () => void };
const teamKey = "offline-team-credential";
const labsKey = "offline-labs-credential";
const test = desktopProviderTest.extend<{ upstream: Upstream }>({ upstream: async ({}, runTest) => {
  const calls: CatalogRequest[] = [];
  let held: ServerResponse | undefined;
  const sharp = (await import("sharp")).default;
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } }).png().toBuffer();
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    const bearer = req.headers.authorization;
    const key = req.headers["x-api-key"];
    const accepted = path === "/labs/v1/models" ? key === labsKey && !bearer
      : bearer === "Bearer " + teamKey && !key;
    calls.push({ method: req.method ?? "", path, accepted });
    res.setHeader("Content-Type", "application/json");
    if (!accepted) { res.writeHead(401).end("{}"); return; }
    if (req.method === "POST" && ["/team/v1/images/generations", "/team/v1/images/edits"].includes(path)) {
      const form = req.headers["content-type"]?.includes("multipart/form-data");
      req.resume();
      if (form !== path.endsWith("edits")) { res.writeHead(400).end("{}"); return; }
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: png.toString("base64") }] }));
      return;
    }
    if (req.method === "POST" && ["/team/v1/embeddings", "/other/v1/embeddings"].includes(path)) {
      // The second gateway assigns a different vector to the same text.
      // A background rebuild may finish on either side of the first query.
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        const { input } = JSON.parse(body) as { input: string[] };
        const data = input.map((text, index) => ({
          index, embedding: path.startsWith("/other/") && /orchard|second space/.test(text) ? [0, 1, 0] : [1, 0, 0],
        }));
        res.end(JSON.stringify({ data, usage: { prompt_tokens: 2 } }));
      });
      return;
    }
    if (path === "/delayed/v1/models") { held = res; return; }
    // Leave this request open until the actual service deadline cancels it.
    if (path === "/timeout/v1/models") return;
    if (path !== "/team/v1/models" && path !== "/labs/v1/models") { res.writeHead(404).end("{}"); return; }
    res.end(JSON.stringify({ data: [{ id: "shared-chat" }, { id: key ? "lab-chat" : "team-chat" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    await runTest({
      origin: "http://127.0.0.1:" + address.port,
      calls, release: () => held?.end(JSON.stringify({ data: [{ id: "late-chat" }] })),
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
} });

const picker = (page: Page) => page.getByRole("button", { name: "服务商", exact: true });
const secret = (page: Page) => page.getByLabel("API Key", { exact: true });
const baseURL = (page: Page) => page.getByLabel("Base URL", { exact: true });
const model = (page: Page) => page.getByLabel("模型 ID", { exact: true });
const catalog = (page: Page) => page.getByRole("button", { name: "获取模型", exact: true });
const choices = (page: Page) => page.getByRole("combobox", { name: "从目录选择模型" });
const save = { name: "保存并重启本地服务", exact: true };

async function add(page: Page, name: string, url: string, key: string) {
  await picker(page).click();
  await page.getByRole("button", { name: "添加连接" }).click();
  await page.getByLabel("连接名称", { exact: true }).fill(name);
  if (name === "Labs") {
    await page.getByRole("combobox", { name: "协议" }).click();
    await page.getByRole("option", { name: /Messages/ }).click();
  }
  await baseURL(page).fill(url);
  await secret(page).fill(key);
}

async function saveAndRestart(page: Page, deleting = false) {
  const button = (deleting ? page.getByRole("alertdialog") : page.locator("#service-keys")).getByRole("button", save);
  await Promise.all([
    page.waitForEvent("framenavigated", frame => frame === page.mainFrame() && frame.url().includes("saved=1")),
    button.click(),
  ]);
  await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
}

test("a custom gateway restores encrypted settings on launch and deletion keeps existing library references @desktop", async ({ providerWindow, upstream }) => {
  const url = upstream.origin + "/team/v1";
  let id: string | undefined;
  await providerWindow.launch(async page => {
    await add(page, "Team", url, "offline-incorrect");
    await catalog(page).click();
    await expect(page.getByText(/目录拒绝了当前凭据/)).toBeVisible();
    await secret(page).fill(teamKey);
    await catalog(page).click();
    await choices(page).click();
    await page.getByRole("option", { name: "shared-chat", exact: true }).click();
    await expect(model(page)).toHaveValue("shared-chat");
    expect(upstream.calls).toEqual([
      { method: "GET", path: "/team/v1/models", accepted: false },
      { method: "GET", path: "/team/v1/models", accepted: true },
    ]);
    await saveAndRestart(page);
    await expect(picker(page)).toContainText("Team");
    const view = await page.evaluate(() => window.riaDesktop!.getSettings());
    expect(view.gateways).toHaveLength(1);
    const row = view.gateways![0];
    id = row.id;
    expect(row).toMatchObject({ name: "Team", hasKey: true, protocol: "responses", baseURL: url, modelId: "shared-chat" });
    expect(row).not.toHaveProperty("encryptedKey");
    expect(row).not.toHaveProperty("apiKey");
    expect(readFileSync(providerWindow.settingsFile, "utf8")).not.toContain(teamKey);
  });
  await providerWindow.launch(async page => {
    await expect(page).toHaveURL(/\/chat$/);
    await page.goto(new URL("/chat?settings=services", page.url()).href);
    await expect(picker(page)).toContainText("Team");
    await expect(secret(page)).toHaveValue("");
    await expect(model(page)).toHaveValue("shared-chat");
    await expect(baseURL(page)).toHaveValue(url);
    const [request] = await Promise.all([
      page.waitForRequest(req => req.url().endsWith("/api/models/gateway")),
      catalog(page).click(),
    ]);
    expect(request.postDataJSON().draft).not.toHaveProperty("apiKey");
    await expect(choices(page)).toBeVisible();
    expect(upstream.calls.at(-1)).toMatchObject({ path: "/team/v1/models", accepted: true });
    await page.getByRole("button", { name: "查看模型", exact: true }).click();
    const row = page.locator("#model-catalog").getByRole("listitem").filter({ hasText: "shared-chat" });
    await expect(row).toContainText("Team · shared-chat");
    expect((await row.textContent())?.match(/shared-chat/g)).toHaveLength(1);
    const [added] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/models/library") && response.request().method() === "POST"),
      row.getByRole("button", { name: "添加", exact: true }).click(),
    ]);
    expect(await added.json()).toMatchObject({ data: { providerId: id, modelId: "shared-chat" } });
    // The first chat model becomes the default. Listing a gateway model
    // alone does not establish tool support, so the chat asks before use.
    const restricted = page.getByRole("alertdialog", { name: "当前模型的部分功能受限" });
    await expect(restricted).toContainText("shared-chat");
    await restricted.getByRole("button", { name: "继续使用" }).click();
    await expect(row.getByRole("button", { name: "已添加", exact: true })).toBeVisible();
    const item = page.locator("#model-library").getByRole("listitem").filter({ hasText: "shared-chat" });
    expect((await item.textContent())?.match(/shared-chat/g)).toHaveLength(1);
    const modelPreferences = { modelMode: "chat", selectedChatModel: { providerId: id, modelId: "shared-chat" }, selectedImageModel: null };
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "Team notes", modelPreferences })).body.data;
    await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
    const remove = page.getByRole("checkbox", { name: "删除此连接" });
    const viewModels = page.getByRole("button", { name: "查看模型", exact: true });
    const impact = page.getByText(/受影响的模型（1）/);
    const linked = page.getByText(/使用此连接的模型（1）/);
    await expect(linked).toContainText("shared-chat");
    await remove.check();
    await expect(viewModels).toBeDisabled();
    await expect(impact).toBeVisible();
    await expect(page.getByText(/将删除「Team」/)).toBeVisible();
    await page.getByRole("button", save).click();
    const confirm = page.getByRole("alertdialog", { name: "删除连接？" });
    await expect(confirm).toContainText("shared-chat");
    expect((await confirm.textContent())?.match(/shared-chat/g)).toHaveLength(1);
    await confirm.getByRole("button", { name: "取消" }).click();
    expect((await page.evaluate(() => window.riaDesktop!.getSettings())).gateways).toHaveLength(1);
    await expect(remove).toBeChecked();
    await remove.uncheck();
    await expect(impact).toBeHidden();
    await expect(linked).toContainText("shared-chat");
    await expect(page.getByText(/将删除「Team」/)).toBeHidden();
    await expect(viewModels).toBeEnabled();
    await remove.check();
    await page.getByRole("button", save).click();
    await saveAndRestart(page, true);
    const state = await page.evaluate(async () => ({
      settings: await window.riaDesktop!.getSettings(), service: await (await fetch("/api/models")).json(),
    }));
    expect(state.settings.gateways).toEqual([]);
    expect(state.service.providers).not.toContainEqual(expect.objectContaining({ providerId: id }));
    expect(state.service.data.library).toContainEqual(expect.objectContaining({ providerId: id, modelId: "shared-chat" }));
    expect(state.service.data.chat.model).toEqual(modelPreferences.selectedChatModel);
    expect(await browserData(page, "/api/models?view=chat-default")).toEqual({ hasModel: false });
    expect(JSON.stringify(state)).not.toContain(teamKey);
    expect(readFileSync(join(providerWindow.data, "logs", "desktop.log"), "utf8")).not.toContain(teamKey);

    // A failed local read on the way back to the chat must not drain its
    // queue. A successful retry then confirms the connection was retired.
    const sends: string[] = [];
    page.on("request", request => { if (request.url().endsWith("/api/chat")) sends.push(request.method()); });
    await page.evaluate(id => {
      window.riaDesktop!.chatStorage!.setItem("ria.chat.queue", JSON.stringify({ [id]: [
        { id: "waiting", text: "Check the notes", attachments: [], queuedMode: "chat" },
      ] }));
    }, chat.id);
    let unavailable = true;
    await page.route("**/api/models", route => unavailable
      ? route.fulfill({ status: 503, json: { error: { message: "Could not read models" } } })
      : route.continue());
    await page.goto(new URL("/chat?conversationId=" + chat.id, page.url()).href);
    const first = page.getByRole("button", { name: "发送第一条", exact: true });
    await expect(first).toBeEnabled();
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("Keep my changes");
    unavailable = false;
    await page.getByRole("button", { name: "重新加载模型库" }).click();
    await expect(page.getByRole("combobox", { name: "选择模型", exact: true })).toContainText("连接已移除");
    const hint = page.getByRole("status").filter({ hasText: "连接已移除" });
    await expect(hint.getByRole("button", { name: "添加模型" })).toBeEnabled();
    await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
    await expect(first).toHaveCount(0);
    await expect(page.locator(".composer-queue-text")).toHaveText("Check the notes");
    await expect(draft).toHaveValue("Keep my changes");
    expect((await browserData(page, "/api/conversations/" + chat.id)).modelPreferences).toEqual(modelPreferences);
    expect(sends).toEqual([]);
  });
});

test("searching saved connections keeps catalogs and authentication separate for a shared model ID @desktop", async ({ providerWindow, upstream }) => {
  await providerWindow.launch(async page => {
    await add(page, "Team", upstream.origin + "/team/v1", teamKey);
    await model(page).fill("shared-chat");
    await saveAndRestart(page);
    await add(page, "Labs", upstream.origin + "/labs/v1", labsKey);
    await model(page).fill("shared-chat");
    await saveAndRestart(page);
    const settings = await page.evaluate(() => window.riaDesktop!.getSettings());
    expect(new Set(settings.gateways?.map(row => row.id)).size).toBe(2);
    expect(readFileSync(providerWindow.settingsFile, "utf8")).not.toContain(labsKey);
    for (const [name, path, offered, other] of [
      ["Labs", "/labs/v1", "lab-chat", "team-chat"],
      ["Team", "/team/v1", "team-chat", "lab-chat"],
    ]) {
      await picker(page).click();
      const search = page.getByRole("combobox", { name: "搜索服务商" });
      await search.fill(path);
      await expect(page.getByRole("option")).toHaveCount(1);
      await search.press("Enter");
      await expect(picker(page)).toContainText(name);
      await expect(secret(page)).toHaveValue("");
      await expect(model(page)).toHaveValue("shared-chat");
      await page.getByRole("button", { name: "查看模型", exact: true }).click();
      const list = page.locator("#model-catalog");
      await expect(list.getByRole("button", { name: "服务商" })).toContainText(name);
      await expect(list).toContainText("shared-chat");
      await expect(list).toContainText(offered);
      await expect(list).not.toContainText(other);
      await page.getByRole("tab", { name: "API 密钥", exact: true }).click();
    }
    expect(upstream.calls).toEqual([
      { method: "GET", path: "/labs/v1/models", accepted: true },
      { method: "GET", path: "/team/v1/models", accepted: true },
    ]);
  });
});

test("a superseded directory request is cancelled and a timeout leaves the draft editable @desktop", async ({ providerWindow, upstream }) => {
  await providerWindow.launch(async page => {
    await add(page, "Team", upstream.origin + "/delayed/v1", teamKey);
    await catalog(page).click();
    await expect.poll(() => upstream.calls).toContainEqual({ method: "GET", path: "/delayed/v1/models", accepted: true });
    const aborted = page.waitForEvent("requestfailed", request => request.url().endsWith("/api/models/gateway"));
    await picker(page).click();
    await page.getByRole("option", { name: /OpenRouter/ }).click();
    await aborted;
    await page.getByRole("button", { name: /Team.*待保存/ }).click();
    await expect(secret(page)).toHaveValue(teamKey);
    await baseURL(page).fill(upstream.origin + "/timeout/v1");
    await expect(secret(page)).toHaveValue("");
    await secret(page).fill(teamKey);
    const [response] = await Promise.all([
      page.waitForResponse(result => result.url().endsWith("/api/models/gateway")),
      catalog(page).click(),
    ]);
    expect((await response.json()).error).toBeTruthy();
    await expect(page.getByRole("status").filter({ hasText: "结果回传" })).toContainText(/模型目录\s*未通过/);
    await model(page).fill("manual-chat");
    await expect(page.getByRole("button", save)).toBeEnabled();
    await baseURL(page).fill(upstream.origin + "/team/v1");
    await secret(page).fill(teamKey);
    await catalog(page).click();
    await expect(choices(page)).toBeVisible();
    upstream.release();
    await choices(page).click();
    await expect(page.getByRole("option", { name: "team-chat", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "late-chat", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(model(page)).toHaveValue("manual-chat");
    expect(upstream.calls.map(call => call.path)).toEqual(["/delayed/v1/models", "/timeout/v1/models", "/team/v1/models"]);
  });
});

test("desktop reopens an image for editing and isolates retrieval after an embedding connection change @desktop", async ({ providerWindow, upstream }) => {
  const imageModelId = "studio-image", embeddingModelId = "studio-vector";
  let asset: { url: string; mediaType: string };
  async function selectEmbedding(page: Page, providerId: string) {
    const embedding = { providerId, modelId: embeddingModelId };
    expect((await browserApi(page, "/api/models/library", "POST", { action: "add", model: embedding })).status).toBe(200);
    const settings = await browserData(page, "/api/models");
    const saved = await browserApi(page, "/api/models", "PUT", { ...settings, embedding });
    expect(saved.body.data.embedding).toEqual(embedding);
  }
  const search = (page: Page) => browserApi(page, "/api/retrieval", "POST", { query: "fruit garden" });
  await providerWindow.launch(async page => {
    await add(page, "Team", upstream.origin + "/team/v1", teamKey);
    await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
    await page.getByLabel("图像模型 ID", { exact: true }).fill(imageModelId);
    await page.getByLabel("嵌入模型 ID", { exact: true }).fill(embeddingModelId);
    await page.getByText("分项测试", { exact: true }).click();
    const check = page.getByRole("button", { name: "编辑示例图" });
    await check.click();
    await page.getByRole("button", { name: "开始测试", exact: true }).click();
    await expect(check.locator("..")).toContainText("通过");
    await saveAndRestart(page);
    const providerId = await page.evaluate(async () => (await window.riaDesktop!.getSettings()).gateways![0].id);
    await selectEmbedding(page, providerId);
    const model = { providerId, modelId: imageModelId };
    expect((await browserApi(page, "/api/models/library", "POST", { action: "add", model })).status).toBe(200);
    const generated = await browserApi(page, "/api/image", "POST", { model, prompt: "blue square" });
    expect(generated.status).toBe(200);
    asset = generated.body.asset;
    expect((await browserApi(page, "/api/knowledge", "POST", { key: "orchard", value: "pear" })).status).toBe(201);
    expect((await search(page)).body.data).toMatchObject([{ key: "orchard" }]);
  });
  await providerWindow.launch(async page => {
    const edited = await browserApi(page, "/api/image", "POST", { prompt: "paint", inputImages: [{ url: asset.url, mediaType: asset.mediaType }] });
    expect(edited.status).toBe(200);
    expect(edited.body.asset.url).not.toBe(asset.url);
    expect(upstream.calls.filter(row => row.path.includes("/images/")).map(row => row.path)).toEqual([
      "/team/v1/images/edits", "/team/v1/images/generations", "/team/v1/images/edits",
    ]);
    await page.goto(new URL("/chat?settings=services", page.url()).href);
    await add(page, "Other", upstream.origin + "/other/v1", teamKey);
    await page.getByText("图像与嵌入模型（可选）", { exact: true }).click();
    await page.getByLabel("嵌入模型 ID", { exact: true }).fill(embeddingModelId);
    await saveAndRestart(page);
    const providerId = await page.evaluate(async () => (await window.riaDesktop!.getSettings()).gateways!.find(row => row.name === "Other")!.id);
    await selectEmbedding(page, providerId);
    expect((await search(page)).body.data).toEqual([]);
    expect((await browserApi(page, "/api/knowledge", "POST", { key: "grove", value: "plum" })).status).toBe(201);
    expect((await search(page)).body.data).toMatchObject([{ key: "grove" }]);
    await expect.poll(async () => (await browserApi(page, "/api/retrieval", "POST", { query: "second space" })).body.data)
      .toMatchObject([{ key: "orchard" }]);
    expect(upstream.calls.at(-1)).toMatchObject({ path: "/other/v1/embeddings", accepted: true });
  });
});
