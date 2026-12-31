import { expect, test as base, type Page } from "@playwright/test";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels, fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { openRecentConversations } from "../helpers/conversations";
import { browserApi } from "../helpers/browser-api";
import { distinctPng } from "../helpers/model-provider";

type App = Awaited<ReturnType<typeof startStandaloneServer>>;
const test = base.extend<{ app: App }>({ app: async ({}, provide) => {
  const runtime = await startStandaloneServer({ modelFixture: true });
  try { await provide(runtime); } finally { await runtime.close(); }
} });

async function open(page: Page, app: App) {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", image: "google/gemini-3.1-flash-image-preview" });
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "聊天里画图" })).body.data;
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  return chat.id as string;
}
async function send(page: Page, text: string) {
  await page.getByPlaceholder(/输入你的问题/).fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}
const answer = (page: Page) => page.getByTestId("message-list").locator('[data-message-role="assistant"]').last();

test("a picture the user asks for in chat is made without an approval, shown in the answer and kept after a reload", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await send(page, "OFFLINE_DRAW 画一只穿宇航服的猫");
  await waitForChatStream(page);
  // The model got the picture back to look at.
  await expect(answer(page)).toContainText("图画好了，我看过了。");
  await expect(page.locator("#chat-approval-card")).toHaveCount(0);
  const picture = answer(page).getByTestId("generated-picture").getByRole("img", { name: "生成的图片", exact: true });
  await expect(picture).toBeVisible();
  await expect(picture).toHaveAttribute("src", /^\/api\/media\/[0-9a-f-]{36}$/);
  await expect.poll(() => picture.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
  await page.screenshot({ path: test.info().outputPath("generated-picture.png"), animations: "disabled" });
  const src = await picture.getAttribute("src");
  const library = (await browserApi(page, "/api/media/library?kind=generated-image")).body.data as { id: string }[];
  expect(library.map(item => `/api/media/${item.id}`)).toContain(src);
  await page.reload();
  await expect(answer(page).getByTestId("generated-picture").getByRole("img")).toHaveAttribute("src", src!);
  const usage = (await browserApi(page, "/api/usage?source=media")).body.data;
  expect(usage.totals).toMatchObject({ requests: 1, costUsd: 0.0123, unknownCostRequests: 0 });
  expect(usage.recent[0]).toMatchObject({ mode: "image", source: "media", status: "success", costSource: "provider" });
  expect(errors).toEqual([]);
});

test("image mode and library regeneration each record the provider's charge", async ({ page, app }) => {
  const chatId = await open(page, app);
  const image = await browserApi(page, "/api/image", "POST", { chatId, prompt: "Draw a red tree." });
  expect(image.status).toBe(200);
  const regenerated = await browserApi(page, `/api/media/${image.body.asset.assetId}/regenerate`, "POST", { confirm: true });
  expect(regenerated.status).toBe(201);
  const usage = (await browserApi(page, "/api/usage?source=media")).body.data;
  expect(usage.totals).toMatchObject({ requests: 2, unknownCostRequests: 0 });
  expect(usage.totals.costUsd).toBeCloseTo(0.0246, 10);
  expect(usage.recent).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
    mode: "image", source: "media", status: "success", costUsd: 0.0123, costSource: "provider",
  })));
  await page.goto(app.origin + "/media?asset=" + regenerated.body.asset.assetId);
  const detail = page.getByRole("region", { name: "媒体详情" });
  await expect(detail.getByText("OpenRouter", { exact: true })).toBeVisible();
  await expect(detail).toContainText(regenerated.body.modelId);
  await expect(detail.getByTestId("asset-prompt")).toHaveText("Draw a red tree.");
});

test("refreshing defaults keeps a new draft on its chosen image model and cannot send to a removed target", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  let revision = 0;
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([
    fixtureLibraryItem(revision ? "next-chat" : "first-chat", ["chat"]),
    fixtureLibraryItem("default-image", ["image"]),
    ...(revision < 2 ? [fixtureLibraryItem("gpt-image-1", ["image"], { providerId: "openai", name: revision ? "Studio updated" : "Studio" })] : []),
  ], { chat: revision ? "next-chat" : "first-chat", image: "default-image" }) }));
  const requests: string[] = [];
  await page.route(/\/api\/(conversations|chat|image)$/, route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(app.origin + "/chat");
  const model = page.getByRole("combobox", { name: "选择模型", exact: true });
  const mode = (name: string) => page.getByRole("combobox", { name, exact: true });
  const select = (name: string) => page.getByRole("option", { name, exact: true }).click();
  await expect(model).toHaveText("first-chat");
  await mode("聊天模式").click();
  await select("文生图模式");
  await model.click();
  await select("Studio");
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  await input.fill("Keep my draft and its destination");
  await page.getByLabel("选择要上传的附件", { exact: true })
    .setInputFiles({ name: "scene.png", mimeType: "image/png", buffer: distinctPng(5) });
  await expect(mode("参考图模式")).toBeVisible();
  const refresh = async () => {
    revision++;
    const reloaded = page.waitForResponse("**/api/models");
    await page.evaluate(() => window.dispatchEvent(new Event("ria:model-preferences-changed")));
    await (await reloaded).finished();
  };
  await refresh();
  await expect(model).toHaveText("Studio updated");
  await expect(input).toHaveValue("Keep my draft and its destination");
  // Untouched choices still inherit the current defaults.
  await mode("参考图模式").click();
  await select("聊天模式");
  await expect(model).toHaveText("next-chat");
  await mode("聊天模式").click();
  await select("参考图模式");
  await expect(model).toHaveText("Studio updated");
  await refresh();
  await expect(model).toContainText("当前模型不可用：gpt-image-1");
  await input.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "先选择一个模型再发送" })).toBeVisible();
  await expect(input).toHaveValue("Keep my draft and its destination");
  expect(requests).toEqual([]);
});

test("a restored editor without an eligible endpoint stays disabled until another model is chosen", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const library = modelsRouteFixture([
    fixtureLibraryItem("offline-editor", ["image"], { imageConstraints: { minReferences: 1 }, endpointImageInput: null }),
    fixtureLibraryItem("working-image", ["image"]),
  ], { image: "offline-editor" });
  library.data.defaultMode = "image";
  await page.route("**/api/models", route => route.fulfill({ json: library }));
  const requests: string[] = [];
  await page.route(/\/api\/(conversations|image)$/, route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(app.origin + "/chat");
  const hint = page.getByRole("status").filter({ hasText: "没有已确认兼容的参考图端点" });
  const draft = page.locator("textarea[data-chat-draft]");
  await expect(hint).toBeVisible();
  await draft.fill("Keep my image draft");
  await draft.press("Enter");
  const choose = page.getByRole("status").filter({ hasText: "先选择一个模型再发送" });
  await choose.getByRole("button", { name: "选择模型" }).click();
  await expect(page.getByRole("option", { name: "offline-editor", exact: true })).toBeDisabled();
  await page.getByRole("option", { name: "working-image", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "选择模型", exact: true })).toHaveText("working-image");
  await expect(choose).toHaveCount(0);
  await expect(draft).toHaveValue("Keep my image draft");
  expect(requests).toEqual([]);
});

test("OpenAI image options follow the selected conversation, model and original mask pair", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const selected = { providerId: "openai", modelId: "gpt-image-1" };
  const settings = modelsRouteFixture([
    fixtureLibraryItem(selected.modelId, ["image"], { providerId: "openai" }),
    fixtureLibraryItem("gpt-image-1.5", ["image"], { providerId: "openai" }),
    fixtureLibraryItem("router-image", ["image"]),
  ]);
  await page.route("**/api/models", route => route.fulfill({ json: settings }));
  // Exercise real uploads, conversation writes and retries without a paid request.
  await page.route("**/api/image", route => route.fulfill({ status: 503, json: { error: { message: "offline-image-refusal" } } }));
  const modelPreferences = { modelMode: "image", selectedImageModel: selected, selectedChatModel: null };
  const first = (await browserApi(page, "/api/conversations", "POST", { title: "Canvas A", modelPreferences })).body.data;
  await browserApi(page, "/api/conversations", "POST", { title: "Canvas B", modelPreferences });
  await page.goto(app.origin + "/chat?conversationId=" + first.id);
  const options = page.getByRole("button", { name: "图片选项", exact: true });
  const panel = page.getByRole("dialog", { name: "图片选项" });
  async function closeOptions() {
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
  const selectedModel = page.getByRole("combobox", { name: "选择模型", exact: true });
  const mask = panel.getByRole("combobox", { name: "蒙版", exact: true });
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  const attachments = page.getByRole("list", { name: "已添加的附件" });
  const image = (name: string) => attachments.getByRole("listitem").filter({ has: page.getByRole("img", { name, exact: true }) });
  await options.click();
  await expect(mask).toHaveCount(0);
  await panel.getByRole("radio", { name: "1:1" }).click();
  await closeOptions();
  await expect(options).toContainText("1:1");
  const conversations = await openRecentConversations(page);
  await conversations.getByRole("button", { name: /^Canvas B/ }).click();
  await expect(options).toHaveText("图片选项");
  await options.click();
  await panel.getByRole("radio", { name: "2:3" }).click();
  await closeOptions();
  await selectedModel.click();
  await page.getByRole("option", { name: "gpt-image-1.5", exact: true }).click();
  await expect(options).toHaveText("图片选项");
  await selectedModel.click();
  await page.getByRole("option", { name: "router-image", exact: true }).click();
  await expect(options).toHaveCount(0);
  await conversations.getByRole("button", { name: /^Canvas A/ }).click();
  await expect(selectedModel).toContainText(selected.modelId);
  await expect(options).toHaveText("图片选项");
  const sharp = (await import("sharp")).default;
  const png = (name: string, id: number) => ({ name, mimeType: "image/png", buffer: distinctPng(id) });
  const jpeg = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).jpeg().toBuffer();
  const transparent = await sharp({ create: { width: 1, height: 1, channels: 4, background: "transparent" } }).png().toBuffer();
  await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles([
    png("source.png", 1), { name: "style.jpg", mimeType: "image/jpeg", buffer: jpeg },
    { name: "mask.png", mimeType: "image/png", buffer: transparent }, png("other.png", 2),
  ]);
  await expect(attachments.getByRole("img")).toHaveCount(4);
  await expect(page.getByRole("combobox", { name: "参考图模式", exact: true })).toContainText("参考图模式");
  await expect(image("source.png")).toContainText("原图");
  await options.click();
  await panel.getByRole("radio", { name: "3:2" }).click();
  await panel.getByRole("radio", { name: "高", exact: true }).click();
  await panel.getByRole("radio", { name: "WEBP" }).click();
  await expect(mask).toContainText("不使用蒙版");
  await mask.click();
  await expect(page.getByRole("option", { name: /source.png|style.jpg/ })).toHaveCount(0);
  await page.getByRole("option", { name: /mask.png/ }).click();
  await expect(mask).toContainText("mask.png");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await closeOptions();
  await image("style.jpg").getByRole("button", { name: "移除这张图片" }).click();
  await expect(image("mask.png")).toContainText("2 · 蒙版");
  const urls = await attachments.getByRole("img").evaluateAll(items => items.map(item => item.getAttribute("src")));
  await input.fill("Edit this picture");
  const send = page.getByRole("button", { name: "发送", exact: true });
  const [request] = await Promise.all([page.waitForRequest("**/api/image"), send.click()]);
  expect(request.postDataJSON()).toEqual({
    prompt: "Edit this picture", chatId: first.id, model: selected,
    aspectRatio: "3:2", quality: "high", outputFormat: "webp", maskIndex: 1,
    inputImages: urls.map(url => ({ url, mediaType: "image/png" })),
  });
  await expect(input).toHaveValue("Edit this picture");
  await expect(send).toBeEnabled();
  await selectedModel.click();
  await page.getByRole("option", { name: "router-image", exact: true }).click();
  await expect(send).toBeDisabled();
  await expect(image("mask.png")).toContainText("2 · 蒙版");
  await expect(page.getByRole("alert").filter({ hasText: "蒙版与当前模型或原图不匹配" })).toBeVisible();
  await selectedModel.click();
  await page.getByRole("option", { name: selected.modelId, exact: true }).click();
  await expect(send).toBeEnabled();
  await expect(options).toContainText("WEBP");
  await image("source.png").getByRole("button", { name: "移除这张图片" }).click();
  await expect(image("mask.png")).toContainText("1 · 蒙版");
  await expect(send).toBeDisabled();
  await page.getByRole("button", { name: "改用普通图片", exact: true }).click();
  await expect(image("mask.png")).toContainText("1 · 原图");
  await options.click();
  await expect(mask).toContainText("不使用蒙版");
  await panel.getByRole("button", { name: "恢复默认" }).click();
  await closeOptions();
  const [retry] = await Promise.all([page.waitForRequest("**/api/image"), send.click()]);
  expect(retry.postDataJSON()).toEqual({
    prompt: "Edit this picture", chatId: first.id, model: selected,
    inputImages: urls.slice(1).map(url => ({ url, mediaType: "image/png" })),
  });
  await expect(send).toBeEnabled();
  for (const name of ["mask.png", "other.png"]) await image(name).getByRole("button", { name: "移除这张图片" }).click();
  await expect(page.getByRole("combobox", { name: "文生图模式", exact: true })).toContainText("文生图模式");
});

test("a failed first image edit restores the prompt, source and mask in its new conversation across reload", async ({ page, app }) => {
  const model = { providerId: "openai", modelId: "gpt-image-1" };
  const settings = modelsRouteFixture([fixtureLibraryItem(model.modelId, ["image"], { providerId: "openai" })]);
  await page.route("**/api/models", route => route.fulfill({ json: {
    ...settings, data: { ...settings.data, defaultMode: "image", image: { model, fallback: null } },
  } }));
  await page.route("**/api/image", route => route.fulfill({ status: 503, json: { error: { message: "offline-image-refusal" } } }));
  await openWorkspace(page, app.origin);
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  await input.fill("Retouch only the masked area");
  const files = ["source.png", "mask.png"].map((name, index) => ({ name, mimeType: "image/png", buffer: distinctPng(index + 1) }));
  await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles(files);
  const attachments = page.getByRole("list", { name: "已添加的附件" });
  await expect(attachments.getByRole("img")).toHaveCount(2);
  const options = page.getByRole("button", { name: "图片选项", exact: true });
  await options.click();
  const panel = page.getByRole("dialog", { name: "图片选项" });
  await panel.getByRole("radio", { name: "高", exact: true }).click();
  await panel.getByRole("combobox", { name: "蒙版", exact: true }).click();
  await page.getByRole("option", { name: /mask.png/ }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  const send = page.getByRole("button", { name: "发送", exact: true });
  const [created, sent] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/conversations")),
    page.waitForRequest("**/api/image"),
    send.click(),
  ]);
  const chatId = (await created.json()).data.id;
  expect(sent.postDataJSON()).toMatchObject({ model, chatId, quality: "high", maskIndex: 1 });
  await expect(send).toBeEnabled();
  await expect(input).toHaveValue("Retouch only the masked area");
  await expect(attachments).toContainText("2 · 蒙版");
  await page.reload();
  await expect(input).toHaveValue("Retouch only the masked area");
  await expect(attachments).toContainText("2 · 蒙版");
  await expect(options).toContainText("高");
  const [retry] = await Promise.all([page.waitForRequest("**/api/image"), send.click()]);
  expect(retry.postDataJSON()).toEqual(sent.postDataJSON());
});

test("a pending image below the viewport only offers to return once the result arrives", async ({ page, app }) => {
  await page.setViewportSize({ width: 1120, height: 760 });
  const chatId = await open(page, app);
  for (const role of ["user", "assistant"]) {
    const saved = await browserApi(page, `/api/conversations/${chatId}/messages`, "POST", { role, content: `Previous ${role}` });
    expect(saved.status).toBeLessThan(300);
  }
  await page.reload();
  await expect(answer(page)).toContainText("Previous assistant");
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/image", async route => {
    await gate;
    await route.continue();
  });
  const requested = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/image");
  try {
    await page.getByPlaceholder(/描述你想生成的图片/).fill("Draw a watercolor landscape.\n\n" + "Use a muted background and a small bird.\n\n".repeat(60));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await requested;
    const pending = answer(page);
    await expect(pending).toContainText("正在生成图片");
    const gap = await pending.evaluate(row => row.getBoundingClientRect().bottom - row.closest(".chat-transcript")!.getBoundingClientRect().bottom);
    expect(gap).toBeGreaterThan(500);
    await pending.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    await expect(latest).toHaveCount(0);
    release();
    await expect(answer(page).getByTestId("generated-image")).toBeAttached();
    await expect(latest).toBeVisible();
  } finally {
    release();
  }
});

test("image mode keeps excess chat references editable across reload without spending the image quota", async ({ page, app }) => {
  const chatId = await open(page, app);
  const settings = (await browserApi(page, "/api/models")).body.data;
  settings.callLimits.imageRequestsPerMinute = 1;
  expect((await browserApi(page, "/api/models", "PUT", settings)).status).toBe(200);
  const prompt = "Combine the reference pictures";
  const files = page.getByLabel("选择要上传的附件", { exact: true });
  await expect(files).toBeEnabled();
  await page.getByPlaceholder(/输入你的问题/).fill(prompt);
  await files.setInputFiles(Array.from({ length: 6 }, (_, i) => ({ name: `ref-${i}.png`, mimeType: "image/png", buffer: distinctPng(i) })));
  const attachments = page.getByRole("list", { name: "已添加的附件" });
  const images = attachments.getByRole("img");
  await expect(images).toHaveCount(6);
  const urls = await images.evaluateAll(items => items.map(item => item.getAttribute("src")));
  const path = "/api/conversations/" + chatId;
  const posts: string[] = [];
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "POST" && (pathname === path + "/messages" || pathname === "/api/image")) posts.push(pathname);
  });
  const selected = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === "PATCH");
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "参考图模式", exact: true }).click();
  expect((await selected).ok()).toBe(true);
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  const sendImage = page.getByRole("button", { name: "发送", exact: true });
  const notice = page.getByText("图片附件过多。", { exact: true });
  for (const count of [6, 5]) {
    if (count === 5) await page.reload();
    await expect(input).toHaveValue(prompt);
    await expect(images).toHaveCount(count);
    await expect(sendImage).toBeEnabled();
    if (count === 6) await sendImage.click(); else await input.press("Enter");
    await expect(notice).toBeVisible();
    await expect(input).toHaveValue(prompt);
    expect(posts).toEqual([]);
    await attachments.getByRole("button", { name: "移除这张图片" }).first().click();
    await expect(images).toHaveCount(count - 1);
    await expect(notice).toBeHidden();
  }
  const submitted = page.waitForResponse(response => response.url().endsWith("/api/image") && response.request().method() === "POST");
  await sendImage.click();
  const generated = await submitted;
  expect(generated.status()).toBe(200);
  expect(generated.request().postDataJSON()).toMatchObject({ prompt, inputImages: urls.slice(2).map(url => ({ url, mediaType: "image/png" })) });
  await expect(answer(page).getByTestId("generated-image")).toBeVisible();
  expect(posts).toEqual([path + "/messages", "/api/image", path + "/messages"]);
});

test("image mode continues editing a generated picture over 8 MiB without uploading it again", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  const chatId = await open(page, app);
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  const sendImage = page.getByRole("button", { name: "发送", exact: true });
  const imageResponse = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/image" && response.request().method() === "POST");
  await input.fill("OFFLINE_LARGE_IMAGE Draw a red tree");
  const originalResponse = imageResponse();
  await sendImage.click();
  const original = await originalResponse;
  expect(original.status()).toBe(200);
  const { asset } = await original.json();
  expect(asset.byteSize).toBeGreaterThan(8 * 1024 * 1024);

  const uploads: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/media/upload") uploads.push(request.url());
  });
  const headResponse = page.waitForResponse(response => new URL(response.url()).pathname === asset.url && response.request().method() === "HEAD");
  await page.getByRole("button", { name: "继续编辑", exact: true }).click();
  expect((await headResponse).status()).toBe(200);
  const composerImage = page.getByRole("list", { name: "已添加的附件" }).getByRole("img");
  await expect(composerImage).toHaveAttribute("src", asset.url);
  await expect(page.getByRole("button", { name: "添加为参考图", exact: true })).toBeVisible();
  await input.fill("Change the tree to blue");
  const editResponse = imageResponse();
  const saved = page.waitForResponse(response => response.url().endsWith(`/api/conversations/${chatId}/messages`) &&
    response.request().method() === "POST" && response.request().postDataJSON()?.role === "assistant");
  await sendImage.click();
  const edited = await editResponse;
  expect(edited.status()).toBe(200);
  expect(edited.request().postDataJSON().inputImages).toEqual([{ url: asset.url, mediaType: "image/png" }]);
  const result = await edited.json();
  const details = await browserApi(page, `/api/media/${result.asset.assetId}/details`, "GET");
  expect(details.body.data.generation.inputImages).toEqual([{ assetId: asset.assetId, mediaType: "image/png" }]);
  expect((await saved).status()).toBe(201);
  await page.reload();
  const pictures = page.getByTestId("generated-image").getByRole("img", { name: "生成的图片", exact: true });
  await expect(pictures).toHaveCount(2);
  for (const [index, source] of [asset.url, result.asset.url].entries()) {
    const picture = pictures.nth(index);
    await expect(picture).toHaveAttribute("src", source);
    // An offscreen lazy image can have dimensions before its data loads.
    await picture.scrollIntoViewIfNeeded();
    await expect(picture).toBeInViewport();
    await expect(picture).toHaveJSProperty("complete", true);
    await picture.evaluate(element => (element as HTMLImageElement).decode());
  }
  expect(uploads).toEqual([]);
  expect(errors).toEqual([]);
});

test("a picture the model decides on by itself waits for approval, showing its description and cost", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await send(page, "OFFLINE_DRAW 总结一下这段话");
  const card = page.locator("#chat-approval-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("生成图片");
  await expect(card).toContainText("A cat in a white spacesuit floating above the Moon");
  await expect(card).toContainText("生成会产生费用");
  await page.screenshot({ path: test.info().outputPath("picture-approval.png"), animations: "disabled" });
  // The review's reason is saved with the call, so the card shows it once the conversation is read back.
  await page.reload();
  await trackChatStreams(page);
  await expect(card).toContainText("生成图片");
  await expect(card).toContainText("用户没有要求画图。");
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await waitForChatStream(page);
  await expect(answer(page)).toContainText("你没有批准，没画。");
  await expect(answer(page).getByTestId("generated-picture")).toHaveCount(0);
});

test("text in the image mode that reads as a question gets a hint, which switches back to chat", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  const input = page.getByRole("textbox").last();
  await input.fill("一只穿宇航服的猫，水彩风格");
  await expect(page.getByTestId("image-question-hint")).toBeHidden();
  await input.fill("为什么天空是蓝色的？");
  await expect(page.getByTestId("image-question-hint")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("image-question-hint.png"), animations: "disabled" });
  await page.getByRole("button", { name: "切回聊天", exact: true }).click();
  await expect(page.getByRole("combobox").filter({ hasText: "聊天模式" })).toBeVisible();
  await expect(page.getByTestId("image-question-hint")).toBeHidden();
  await expect(page.getByPlaceholder(/输入你的问题/)).toHaveValue("为什么天空是蓝色的？");
});

test("a picture made between two pieces of text shows where it was made, holds its place while it is made, and keeps that order after a reload", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await send(page, "OFFLINE_DRAW_TEXT 画一座灯塔");
  // The words before the picture, then the picture's own place while it is made.
  await expect(answer(page)).toContainText("先说明一下：要画一座灯塔。");
  const pending = answer(page).getByTestId("generating-picture");
  await expect(pending).toBeVisible();
  await expect(pending).toContainText("正在生成图片");
  // Measured from the words before it: the answer's record above may grow as the turn goes on.
  const below = () => answer(page).evaluate(node => {
    const text = [...node.querySelectorAll(".markdown-message")].find(element => element.textContent?.includes("先说明一下"))!.getBoundingClientRect().bottom;
    const box = node.querySelector('[data-testid="generating-picture"], [data-testid="generated-picture"]')!.getBoundingClientRect();
    return { gap: box.top - text, height: box.height };
  });
  const held = await below();
  const picture = answer(page).getByTestId("generated-picture");
  await expect(picture).toBeVisible({ timeout: 15_000 });
  // It lands where it was being made, as large as the room it held.
  const landed = await below();
  expect(Math.abs(landed.gap - held.gap)).toBeLessThanOrEqual(1);
  expect(Math.abs(landed.height - held.height)).toBeLessThanOrEqual(2);
  await waitForChatStream(page);
  await expect(answer(page)).toContainText("后面再补一句说明。");
  const order = async () => answer(page).evaluate(node => {
    const at = (selector: string, text?: string) => [...node.querySelectorAll(selector)].find(element => !text || element.textContent?.includes(text))!.getBoundingClientRect().top;
    return { before: at(".markdown-message", "先说明一下"), picture: at('[data-testid="generated-picture"]'), after: at(".markdown-message", "后面再补一句") };
  });
  const live = await order();
  expect(live.before).toBeLessThan(live.picture);
  expect(live.picture).toBeLessThan(live.after);
  // Its prompt is not shown over the picture.
  await expect(picture.getByRole("img")).not.toHaveAttribute("title", /.+/);
  await page.reload();
  await expect(answer(page).getByTestId("generated-picture")).toBeVisible();
  const saved = await order();
  expect(saved.before).toBeLessThan(saved.picture);
  expect(saved.picture).toBeLessThan(saved.after);
});

test("a picture in the conversation opens with one click or its button, Esc returns to it, and the viewer leads to its media detail", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await send(page, "OFFLINE_DRAW 画一只穿宇航服的猫");
  await waitForChatStream(page);
  const figure = answer(page).getByTestId("generated-picture");
  const image = figure.getByRole("img", { name: "生成的图片", exact: true });
  const openViewer = figure.getByRole("button", { name: "查看大图", exact: true });
  const copyImage = figure.getByRole("button", { name: "复制图片", exact: true });
  const src = (await image.getAttribute("src"))!;
  await figure.hover();
  await expect(openViewer).toBeVisible();
  await expect(copyImage).toBeVisible();
  const toolbar = figure.locator(".chat-picture-actions");
  await expect(toolbar).toHaveCSS("opacity", "1");
  const [imageBox, toolbarBox] = await Promise.all([image.boundingBox(), toolbar.boundingBox()]);
  // The fixture is square, so the element box and the painted image must both be square.
  expect(imageBox!.width).toBeCloseTo(imageBox!.height, 0);
  expect(toolbarBox!.x).toBeGreaterThanOrEqual(imageBox!.x);
  expect(toolbarBox!.y).toBeGreaterThanOrEqual(imageBox!.y);
  expect(toolbarBox!.x + toolbarBox!.width).toBeLessThanOrEqual(imageBox!.x + imageBox!.width);
  expect(toolbarBox!.y + toolbarBox!.height).toBeLessThanOrEqual(imageBox!.y + imageBox!.height);
  const scroller = page.getByTestId("message-list");
  const scrolled = await scroller.evaluate(node => node.scrollTop);
  await expect(figure.getByRole("button", { name: "继续编辑", exact: true })).toHaveCount(0);
  await image.click();
  const viewer = page.locator(".image-viewer");
  await expect(viewer).toBeVisible();
  await expect(viewer.locator(".image-viewer-picture")).toHaveAttribute("src", src);
  await expect(viewer.getByRole("button", { name: "适应窗口", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  // Let the viewer restore the viewport before opening a menu that dismisses on scroll.
  await expect(page.locator(".image-viewer-overlay")).toHaveCount(0);
  await expect(openViewer).toBeFocused();
  expect(await scroller.evaluate(node => node.scrollTop)).toBe(scrolled);
  await page.locator("textarea[data-chat-draft]").fill("这张图表现了什么？");
  await image.scrollIntoViewIfNeeded();
  await image.click({ button: "right" });
  const reused = page.waitForResponse(response => response.url().endsWith(src) && response.request().method() === "HEAD");
  await page.getByRole("menuitem", { name: "附加到输入栏", exact: true }).click();
  expect((await reused).ok()).toBe(true);
  await expect(page.getByRole("list", { name: "已添加的附件" }).getByRole("img")).toHaveAttribute("src", src);
  await expect(page.locator("textarea[data-chat-draft]")).toHaveValue("这张图表现了什么？");
  const thumbnail = page.getByRole("list", { name: "已添加的附件" }).getByRole("button", { name: /^查看大图/ });
  await thumbnail.focus();
  await page.keyboard.press("Enter");
  await expect(viewer.locator(".image-viewer-picture")).toHaveAttribute("src", src);
  await page.keyboard.press("Escape");
  await expect(thumbnail).toBeFocused();
  await expect(page.locator("textarea[data-chat-draft]")).toHaveValue("这张图表现了什么？");
  await openViewer.click();
  await viewer.getByRole("link", { name: "在媒体库中查看", exact: true }).click();
  const id = src.split("/").at(-1)!;
  await expect(page).toHaveURL(new RegExp(`/media\\?asset=${id}$`));
  const detail = page.getByRole("region", { name: "媒体详情" });
  await expect(detail).toContainText(id);
  // The full prompt is there, and only there.
  await expect(detail.getByTestId("asset-prompt")).toHaveText("A cat in a white spacesuit floating above the Moon, studio light");
  // The library's own card for it says what it is, not its prompt.
  await expect(page.locator(`article[aria-label="媒体 ${id}"]`)).not.toContainText("spacesuit");
});

test("adding a picture to the next question grows the message box smoothly: the send button, the box's bottom, the reading position and the draft stay put", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open(page, app);
  await send(page, "OFFLINE_DRAW 画一只穿宇航服的猫");
  await waitForChatStream(page);
  const figure = answer(page).getByTestId("generated-picture");
  await expect(figure.getByRole("button", { name: "继续编辑", exact: true })).toHaveCount(0);
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  const input = page.getByPlaceholder(/描述你想生成的图片/);
  const attachments = page.getByRole("list", { name: "已添加的附件" });
  // Its name changes while it works ("加入中..."), so use its place inside the corner toolbar.
  const actions = figure.locator(".chat-picture-actions").getByRole("button");
  const reuse = actions.nth(2);
  await expect(reuse).toHaveAttribute("aria-label", "继续编辑");
  const [viewSize, reuseSize] = await Promise.all([actions.first().boundingBox(), reuse.boundingBox()]);
  expect(reuseSize?.height).toBe(viewSize?.height);
  expect(reuseSize?.width).toBe(viewSize?.width);
  const composerBody = page.locator(".composer-body");
  const settleComposer = () => composerBody.evaluate(node => Promise.all(node.getAnimations({ subtree: true })
    .filter(animation => animation instanceof CSSTransition && animation.transitionProperty === "height")
    .map(animation => animation.finished.catch(() => {}))));
  const layout = () => page.evaluate(() => {
    const form = document.querySelector("form textarea")!.closest("form")!;
    const list = document.querySelector('[data-testid="message-list"]')!;
    // Where the reader is: how far the transcript is from its end, which stays the same as the box grows.
    return { bottom: Math.round(form.getBoundingClientRect().bottom), fromEnd: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight) };
  });
  const readAtBottom = async () => {
    // Establish the reading position after the composer settles, before measuring any reuse layout changes.
    await settleComposer();
    await page.getByTestId("message-list").evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
    await expect(reuse).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => (await layout()).fromEnd).toBeLessThanOrEqual(2);
    return layout();
  };
  const watchStop = () => page.evaluate(() => {
    const seen = { stop: false };
    new MutationObserver(() => { if (document.querySelector('button[aria-label="停止"]')) seen.stop = true; }).observe(document.body, { subtree: true, childList: true, attributes: true });
    (window as unknown as { __seen: typeof seen }).__seen = seen;
  });
  // A slow read of the picture's type, an empty draft, then one already written, then one that fails.
  let release!: () => void, gate = new Promise<void>(resolve => { release = resolve; }), fail = false;
  await page.route(/\/api\/media\/[0-9a-f-]{36}$/, async route => {
    if (route.request().method() !== "HEAD") return route.continue();
    await gate;
    return fail ? route.fulfill({ status: 500 }) : route.continue();
  });
  for (const draft of ["", "这张图里"]) {
    if (draft) { await attachments.getByRole("button", { name: "移除这张图片" }).click(); await expect(attachments).toHaveCount(0); }
    await input.fill(draft);
    const before = await readAtBottom();
    await watchStop();
    await reuse.click();
    await expect(reuse).toHaveAttribute("aria-label", "加入中...");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    const whileReading = await layout();
    expect(whileReading.bottom).toBe(before.bottom);
    expect(Math.abs(whileReading.fromEnd - before.fromEnd)).toBeLessThanOrEqual(2);
    release();
    await expect(attachments.getByRole("img")).toHaveCount(1);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    await settleComposer();
    const after = await layout();
    expect(after.bottom).toBe(before.bottom);
    expect(Math.abs(after.fromEnd - before.fromEnd)).toBeLessThanOrEqual(2);
    expect((await page.evaluate(() => (window as unknown as { __seen: { stop: boolean } }).__seen)).stop, "the page never turned busy").toBe(false);
    gate = new Promise<void>(resolve => { release = resolve; });
  }
  await attachments.getByRole("button", { name: "移除这张图片" }).click();
  fail = true;
  const before = await readAtBottom();
  await reuse.click();
  release();
  await expect(page.getByRole("alert").filter({ hasText: "读取图片失败" }).first()).toBeVisible();
  await expect(attachments).toHaveCount(0);
  expect((await layout()).bottom).toBe(before.bottom);
  await expect(input).toHaveValue("这张图里");
  await expect(reuse).toBeEnabled();
});

test("reusing a stored image checks for a missed archive while loading its type", async ({ page, app }) => {
  const chatId = await open(page, app);
  // Leave the new page without a ready notification until after the HEAD request starts.
  let connect!: () => void;
  const blocked = new Promise<void>(resolve => { connect = resolve; });
  await page.route("**/api/conversations/events", async route => { await blocked; await route.continue(); });
  await page.reload();
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await page.getByPlaceholder(/描述你想生成的图片/).fill("Draw a red tree");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const reuse = page.getByRole("button", { name: "继续编辑", exact: true });
  await expect(reuse).toBeVisible();
  let finish!: () => void;
  const head = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/api/media/*", async route => {
    if (route.request().method() === "HEAD") await head;
    await route.continue();
  });
  const requested = page.waitForRequest(req => req.method() === "HEAD" && req.url().includes("/api/media/"));
  try {
    await reuse.click();
    await requested;
    const changed = await browserApi(page, "/api/conversations/" + chatId, "PATCH", { archived: true });
    expect(changed.status).toBe(200);
  } finally { finish(); connect(); }
  await expect(reuse).toBeEnabled();
  await expect(page.getByRole("list", { name: "已添加的附件" })).toHaveCount(0);
  await expect(page.getByText("会话已切换或历史加载失败，请重新加载会话后再发送。")).toBeVisible();
});
