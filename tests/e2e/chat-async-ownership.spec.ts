import { expect, test, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { testPng } from "../helpers/model-provider";
import { openRecentConversations } from "../helpers/conversations";
import { chosenWords, chooseFromSlashMenu } from "../helpers/slash-menu";

const now = "2026-10-03T00:00:00Z";
const asset = { assetId: "11111111-1111-4111-8111-111111111111", relativePath: "media/a.png", mediaType: "image/png", url: "/api/media/11111111-1111-4111-8111-111111111111" };
const draft = (page: Page) => page.locator("textarea[data-chat-draft]");
const send = (page: Page) => page.getByRole("button", { name: "发送", exact: true });
const picker = (page: Page) => page.getByLabel("选择要上传的附件", { exact: true });
const attached = (page: Page) => page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove');

function deferred() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  return { gate, release };
}

async function controlNotices(page: Page) {
  await page.addInitScript(() => {
    class Notices extends EventTarget {
      constructor(url: string) {
        super();
        if (url === "/api/conversations/events") Reflect.set(window, "notices", this);
      }
      close() {}
    }
    Reflect.set(window, "EventSource", Notices);
  });
  return (type: string, data = {}) => page.evaluate(({ type, data }) => {
    Reflect.get(window, "notices").dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }, { type, data });
}

async function open(page: Page, empty = false) {
  const chat = "anthropic/claude-opus-4.6", image = "google/gemini-3.1-flash-image-preview";
  let chats = ["A", "B"].map(id => ({ id, title: "Session " + id, lastMessageAt: now, messageCount: 2 }));
  const writes: Array<{ id: string; role: string; status: string; content: string }> = [];
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([
    fixtureLibraryItem(chat, ["chat"]), fixtureLibraryItem(image, ["image"], { endpointImageInput: true, supportsTools: false }),
  ], { chat, image }) }));
  let created = !empty;
  await page.route("**/api/conversations", route => {
    if (route.request().method() === "POST") {
      created = true;
      return route.fulfill({ status: 201, json: { data: chats[0] } });
    }
    return route.fulfill({ json: { data: created ? chats : [] } });
  });
  await page.route("**/api/conversations/*", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    const data = chats.find(item => item.id === id);
    const method = route.request().method();
    if (method === "PATCH" && data) Object.assign(data, route.request().postDataJSON());
    if (method === "DELETE" || (data && "archived" in data && data.archived)) chats = chats.filter(item => item !== data);
    return route.fulfill({ json: { data } });
  });
  await page.route("**/api/conversations/*/messages", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
    if (route.request().method() === "POST") {
      writes.push({ ...route.request().postDataJSON(), id });
      return route.fulfill({ status: 201, json: { data: route.request().postDataJSON() } });
    }
    return route.fulfill({ json: { data: ["user", "assistant"].map(role => ({
      id: role + id, clientMessageId: role + id, role, content: role + " from " + id, createdAt: now,
    })) } });
  });
  await page.route("**/api/conversations/*/summary", route => route.fulfill({ json: { data: route.request().url().includes("/B/")
    ? { summary: "Saved B summary", coveredIds: ["assistantB"] } : null } }));
  await page.route("**/api/media/11111111-1111-4111-8111-111111111111", route => route.fulfill({ contentType: "image/png", body: testPng }));
  await page.goto(empty ? "/chat" : "/chat?conversationId=A");
  if (!empty) await expect(page.getByText("assistant from A", { exact: true })).toBeVisible();
  await expect(picker(page)).toBeEnabled();
  return writes;
}

async function switchTo(page: Page, id: string) {
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail })), id);
  await expect(page.getByText("assistant from " + id, { exact: true })).toBeVisible();
}

test("a removal during creation prevents the first submission and returns the draft", async ({ page }) => {
  const notice = await controlNotices(page);
  await open(page, true);
  const { gate, release } = deferred();
  let sends = 0;
  await page.route("**/api/chat", route => { sends++; return route.abort(); });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    await gate;
    await route.fulfill({ status: 201, json: { data: { id: "A", title: "Removed" } } });
  });
  await draft(page).fill("Keep this question");
  const creating = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "POST");
  await send(page).click();
  try {
    await creating;
    await notice("changed", { removedIds: ["A"] });
  } finally { release(); }
  await expect(draft(page)).toHaveValue("Keep this question");
  await expect(send(page)).toBeEnabled();
  expect(sends).toBe(0);
  await expect(page.locator(".sidebar-chat-open")).toHaveCount(0);
});

for (const reconnect of [false, true]) test(`an offscreen upload checks a missed archive before writing (${reconnect ? "reconnect" : "first connection"})`, async ({ page }) => {
  const notice = await controlNotices(page);
  await open(page);
  if (reconnect) await notice("ready");
  const { gate, release } = deferred();
  await page.route("**/api/media/upload", async route => {
    await gate;
    await route.fulfill({ json: { data: [{ ...asset, filename: "late.png" }] } });
  });
  await page.route("**/api/conversations/A", route => route.fulfill({ json: { data: { id: "A", archived: true } } }));
  await draft(page).fill("Owner text");
  const started = page.waitForRequest("**/api/media/upload");
  const checked = page.waitForResponse("**/api/conversations/A");
  try {
    await picker(page).setInputFiles({ name: "late.png", mimeType: "image/png", buffer: testPng });
    await started;
    await switchTo(page, "B");
    if (reconnect) await notice("error");
    await notice("ready");
  } finally { release(); }
  await (await checked).finished();
  await switchTo(page, "A");
  await expect(picker(page)).toBeEnabled();
  await expect(attached(page)).toHaveCount(0);
  await expect(draft(page)).toHaveValue("Owner text");
});

test("a late archive notice cannot revoke a newer restored summary", async ({ page }) => {
  const notice = await controlNotices(page);
  const restored = { id: "C", title: "Session C", lastMessageAt: now, updatedAt: "2026-10-04T00:00:00.000Z" };
  await open(page);
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [
    { ...restored, id: "B", title: "Session B" }, restored,
  ] } }));
  await switchTo(page, "C");
  await expect(picker(page)).toBeEnabled();
  await draft(page).fill("Restored draft");
  const refreshed = page.waitForResponse("**/api/conversations");
  await notice("changed", { removedIds: ["C"], archivedAt: { C: now } });
  await (await refreshed).finished();
  await expect(page.getByText("assistant from C", { exact: true })).toBeVisible();
  await expect(draft(page)).toHaveValue("Restored draft");
});

test("an unbound upload stays with the first draft across navigation", async ({ page }) => {
  const { gate, release } = deferred();
  await open(page, true);
  await page.route("**/api/media/upload", async route => {
    await gate;
    await route.fulfill({ json: { data: [{ ...asset, filename: "first.png" }] } });
  });
  await draft(page).fill("First question");
  const started = page.waitForRequest("**/api/media/upload");
  try {
    await picker(page).setInputFiles({ name: "first.png", mimeType: "image/png", buffer: testPng });
    await started;
    await page.getByRole("link", { name: "首页", exact: true }).click();
    await expect(draft(page)).toHaveCount(0);
    await page.goBack();
    await expect(draft(page)).toHaveValue("First question");
    await draft(page).fill("Updated question");
    await expect(send(page)).toBeDisabled();
  } finally { release(); }
  await expect(attached(page)).toHaveCount(1);
  await expect(send(page)).toBeEnabled();
  await page.reload();
  await expect(draft(page)).toHaveValue("Updated question");
  await expect(attached(page)).toHaveCount(1);
});

test("a preference save cannot cancel opening an unloaded conversation", async ({ page }) => {
  await open(page);
  const save = deferred(), read = deferred();
  await page.route("**/api/conversations/A", async route => {
    await save.gate;
    await route.fulfill({ json: { data: { id: "A", modelPreferences: route.request().postDataJSON().modelPreferences } } });
  });
  await page.route("**/api/conversations/C", async route => {
    await read.gate;
    await route.fulfill({ json: { data: { id: "C", title: "Session C", lastMessageAt: now, messageCount: 2 } } });
  });
  const saving = page.waitForRequest("**/api/conversations/A");
  const saved = page.waitForResponse("**/api/conversations/A");
  const loading = page.waitForRequest("**/api/conversations/C");
  try {
    await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
    await page.getByRole("option", { name: "文生图模式", exact: true }).click();
    await saving;
    await switchTo(page, "C");
    await loading;
    await expect(picker(page)).toBeDisabled();
    save.release();
    await (await saved).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  } finally { save.release(); read.release(); }
  await expect(picker(page)).toBeEnabled();
  await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
});

test("an upload blocks only its own send and does not restore cleared text", async ({ page }) => {
  const { gate, release } = deferred();
  await open(page);
  await page.route("**/api/media/upload", async route => {
    await gate;
    await route.fulfill({ json: { data: [{ ...asset, filename: "a.png" }] } });
  });
  await draft(page).fill("A before upload");
  const started = page.waitForRequest("**/api/media/upload");
  try {
    await picker(page).setInputFiles({ name: "a.png", mimeType: "image/png", buffer: testPng });
    await started;
    await expect(send(page)).toBeDisabled();
    await draft(page).clear();
    await switchTo(page, "B");
    await draft(page).fill("Just for B");
    await expect(send(page)).toBeEnabled();
    await expect(picker(page)).toBeEnabled();
    await switchTo(page, "A");
    await expect(picker(page)).toBeDisabled();
  } finally { release(); }
  await expect(attached(page)).toHaveCount(1);
  await expect(draft(page)).toHaveValue("");
  await switchTo(page, "B");
  await expect(draft(page)).toHaveValue("Just for B");
  await expect(attached(page)).toHaveCount(0);
});

for (const action of ["归档", "删除"]) test("removing the upload owner revokes delayed writes via " + action, async ({ page }) => {
  await open(page);
  const { gate, release } = deferred();
  await page.route("**/api/media/upload", async route => {
    await gate;
    await route.fulfill({ json: { data: [{ ...asset, filename: "gone.png" }] } });
  });
  const started = page.waitForRequest("**/api/media/upload");
  const response = page.waitForResponse("**/api/media/upload");
  try {
    await picker(page).setInputFiles({ name: "gone.png", mimeType: "image/png", buffer: testPng });
    await started;
    const list = await openRecentConversations(page);
    await list.getByRole("button", { name: "会话操作：Session A", exact: true }).click();
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    if (action === "删除") await page.getByRole("alertdialog").getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(page.getByText("assistant from B", { exact: true })).toBeVisible();
    await expect(picker(page)).toBeEnabled();
    await draft(page).fill("B draft");
  } finally { release(); }
  await (await response).finished();
  await expect(draft(page)).toHaveValue("B draft");
  await expect(attached(page)).toHaveCount(0);
  await page.reload();
  await expect(draft(page)).toHaveValue("B draft");
  expect(await page.evaluate(() => localStorage.getItem("ria.chat.draft.A"))).toBeNull();
});

test("manual compaction completing off screen preserves the selected summary and composer", async ({ page }) => {
  await open(page);
  const { gate, release } = deferred();
  await page.route("**/api/tools/run", async route => {
    await gate;
    await route.fulfill({ json: { data: { status: "compacted", freedTokens: 5 } } });
  });
  await chooseFromSlashMenu(page, "压缩上下文");
  const started = page.waitForRequest("**/api/tools/run");
  await page.getByRole("button", { name: "开始整理", exact: true }).click();
  expect((await started).postDataJSON().chatId).toBe("A");
  const refreshed = page.waitForResponse("**/api/conversations/A/summary");
  const marker = page.locator("[data-compaction-marker]");
  try {
    await switchTo(page, "B");
    await draft(page).fill("B follow-up");
    await expect(marker).toHaveCount(1);
    await expect(send(page)).toBeEnabled();
  } finally { release(); }
  await (await refreshed).finished();
  await marker.locator("summary").click();
  await expect(marker).toContainText("Saved B summary");
  await expect(draft(page)).toHaveValue("B follow-up");
  await expect(page.getByText("上下文已压缩", { exact: true })).toHaveCount(0);
});

test("a late compaction failure cannot restore a tool over newer input on returning", async ({ page }) => {
  await open(page);
  const { gate, release } = deferred();
  await page.route("**/api/tools/run", async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "Cannot compact A" } } });
  });
  await chooseFromSlashMenu(page, "压缩上下文");
  await draft(page).fill("Old focus");
  const started = page.waitForRequest("**/api/tools/run");
  await page.getByRole("button", { name: "开始整理", exact: true }).click();
  await started;
  try {
    await switchTo(page, "B");
    await switchTo(page, "A");
    await expect(page.locator(".reply-pending")).toContainText("正在整理上下文");
    await draft(page).fill("New question in A");
  } finally { release(); }
  await expect(send(page)).toBeEnabled();
  await expect(draft(page)).toHaveValue("New question in A");
  await expect(chosenWords(page)).toHaveCount(0);
});

test("a conversion error settles only its own placeholder and preserves a later A draft", async ({ page }) => {
  const writes = await open(page);
  const { gate, release } = deferred();
  await page.route("**/api/media/upload", route => route.fulfill({ json: { data: [{ ...asset, filename: "report.pdf", mediaType: "application/pdf" }] } }));
  await page.route("**/api/tools/run", async route => {
    await gate;
    await route.fulfill({ status: 400, json: { error: { message: "Conversion refused" } } });
  });
  await chooseFromSlashMenu(page, "转换并导出文档");
  await picker(page).setInputFiles({ name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF") });
  await expect(attached(page)).toHaveCount(1);
  const started = page.waitForRequest("**/api/tools/run");
  await page.getByRole("button", { name: "转换", exact: true }).click();
  expect((await started).postDataJSON().chatId).toBe("A");
  try {
    await switchTo(page, "B");
    await draft(page).fill("B follow-up");
    await expect(send(page)).toBeEnabled();
    await switchTo(page, "A");
    await expect(page.getByTestId("message-list")).toContainText("正在转换");
    await draft(page).fill("A next");
  } finally { release(); }
  await expect(page.getByTestId("message-list")).toContainText("转换失败");
  await expect(chosenWords(page)).toHaveCount(0);
  await expect(draft(page)).toHaveValue("A next");
  await expect(attached(page)).toHaveCount(1);
  expect(writes.map(entry => [entry.id, entry.role, entry.status])).toEqual([["A", "user", "success"], ["A", "assistant", "error"]]);
});

async function startPartialConversion(page: Page, gate?: Promise<void>) {
  const secondId = "22222222-2222-4222-8222-222222222222";
  await page.route("**/api/media/upload", route => route.fulfill({ json: { data: [
    { ...asset, filename: "report.pdf", mediaType: "application/pdf" },
    { assetId: secondId, url: "/api/media/" + secondId, filename: "other.pdf", mediaType: "application/pdf" },
  ] } }));
  const calls: string[] = [];
  await page.route("**/api/tools/run", async route => {
    const { attachmentId, format } = route.request().postDataJSON().input;
    calls.push(attachmentId);
    await gate;
    if (attachmentId === secondId) return route.fulfill({ status: 400, json: { error: { message: "Conversion refused" } } });
    return route.fulfill({ json: { data: { attachmentId, format, filename: "report.docx", downloadUrl: `/api/media/${attachmentId}/export?format=${format}` } } });
  });
  await chooseFromSlashMenu(page, "转换并导出文档");
  await picker(page).setInputFiles(["report.pdf", "other.pdf"].map(name => ({ name, mimeType: "application/pdf", buffer: Buffer.from("%PDF") })));
  await expect(attached(page)).toHaveCount(2);
  await page.getByRole("button", { name: "转换", exact: true }).click();
  return { calls, secondId };
}

test("settling a partial conversion leaves a newer draft in another tab intact after reload", async ({ page, context }) => {
  await open(page);
  const { gate, release } = deferred();
  const peer = await context.newPage();
  try {
    const { calls } = await startPartialConversion(page, gate);
    await expect.poll(() => calls.length).toBe(2);
    await open(peer);
    await expect(attached(peer)).toHaveCount(2);
    await draft(peer).fill("Independent follow-up");
  } finally { release(); }
  await expect(page.getByTestId("message-list")).toContainText("1 个文件已转换，1 个失败");
  await expect(attached(page)).toHaveCount(1);
  await peer.reload();
  await expect(draft(peer)).toHaveValue("Independent follow-up");
  await expect(attached(peer)).toHaveCount(2);
});

for (const lookup of ["saved", "unavailable"]) test(`a partial document conversion keeps its download after the result receipt is lost (lookup ${lookup})`, async ({ page }) => {
  await open(page);
  const rows: Array<{ id: string; clientMessageId: string; role: string; status: string; content: string }> = [];
  let confirmed = false, lookups = 0;
  await page.route("**/api/conversations/A/messages", route => {
    if (route.request().method() === "POST") {
      const row = route.request().postDataJSON();
      rows.push({ ...row, id: row.clientMessageId });
      return row.role === "assistant" ? route.abort() : route.fulfill({ status: 201, json: { data: row } });
    }
    return route.fulfill({ json: { data: [
      { id: "assistantA", role: "assistant", content: "assistant from A" },
      ...rows.filter(row => confirmed || row.role === "user"),
    ] } });
  });
  await page.route("**/api/conversations/A/messages/*", route => {
    lookups++;
    const saved = rows.find(row => route.request().url().endsWith("/" + row.id));
    return lookup === "saved" ? route.fulfill({ json: { data: saved } }) : route.abort();
  });
  const { calls, secondId } = await startPartialConversion(page);
  const download = page.getByRole("button", { name: "下载 Word · report.docx" });
  const warning = page.getByText(/暂时无法确认结果是否已保存到会话/);
  await expect(download).toBeVisible();
  await expect(page.getByTestId("message-list")).toContainText("1 个文件已转换，1 个失败");
  await expect(attached(page)).toHaveCount(1);
  await expect(warning).toHaveCount(lookup === "saved" ? 0 : 1);
  await switchTo(page, "B");
  await expect(warning).toHaveCount(0);
  confirmed = true;
  await switchTo(page, "A");
  await expect(warning).toHaveCount(0);
  await expect(download).toHaveCount(1);
  expect(lookups).toBe(1);
  expect(calls.sort()).toEqual([asset.assetId, secondId]);
  expect(rows.map(row => [row.role, row.status])).toEqual([["user", "success"], ["assistant", "success"]]);
});

test("image generation survives switching without blocking B or losing the A result", async ({ page }) => {
  const writes = await open(page);
  const { gate, release } = deferred();
  await page.route("**/api/image", async route => {
    await gate;
    await route.fulfill({ json: { asset, modelId: "test-image" } });
  });
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await draft(page).fill("Draw rain");
  const started = page.waitForRequest("**/api/image");
  await send(page).click();
  expect((await started).postDataJSON().chatId).toBe("A");
  try {
    await switchTo(page, "B");
    await draft(page).fill("B follow-up");
    await expect(send(page)).toBeEnabled();
    await switchTo(page, "A");
    await expect(page.getByTestId("message-list")).toContainText("正在生成图片");
    await draft(page).fill("A next");
  } finally { release(); }
  await expect(page.getByTestId("message-list")).toContainText("图片生成完成 · test-image");
  await expect(page.getByRole("combobox").filter({ hasText: "文生图模式" })).toBeVisible();
  await expect(page.getByTestId("generated-image")).toBeAttached();
  await expect(draft(page)).toHaveValue("A next");
  expect(writes.map(entry => [entry.id, entry.role])).toEqual([["A", "user"], ["A", "assistant"]]);
});

test("the first image prompt and file survive a creation failure and leave the draft after success", async ({ page }) => {
  const writes = await open(page, true);
  await page.route("**/api/media/upload", route => route.fulfill({ json: { data: [{ ...asset, filename: "first.png" }] } }));
  await page.route("**/api/image", route => route.fulfill({ json: { asset, modelId: "first-image" } }));
  let refuseCreation = true;
  await page.route("**/api/conversations", route => {
    if (route.request().method() !== "POST" || !refuseCreation) return route.fallback();
    refuseCreation = false;
    return route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Image conversation unavailable" } } });
  });
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await picker(page).setInputFiles({ name: "first.png", mimeType: "image/png", buffer: testPng });
  await expect(attached(page)).toHaveCount(1);
  await draft(page).fill("Draw rain");
  await send(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "Image conversation unavailable" })).toBeVisible();
  await expect(draft(page)).toHaveValue("Draw rain");
  await expect(attached(page)).toHaveCount(1);
  expect(writes).toHaveLength(0);
  const started = page.waitForRequest("**/api/image");
  await send(page).click();
  expect((await started).postDataJSON().chatId).toBe("A");
  await expect(page.getByTestId("message-list")).toContainText("图片生成完成 · first-image");
  expect(writes.map(entry => [entry.id, entry.role])).toEqual([["A", "user"], ["A", "assistant"]]);
  expect(writes[0].content).toContain("first.png");
  await expect(draft(page)).toHaveValue("");
  await expect(attached(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ria.chat.draft.:new"))).toBeNull();
});

test("reopening a first image conversation confirms a lost receipt without generating twice", async ({ page }) => {
  await controlNotices(page);
  await open(page, true);
  const rows: Array<{ id: string; clientMessageId: string; role: string; status: string; content: string }> = [];
  let generations = 0, lookups = 0, historyReads = 0;
  await page.route("**/api/image", route => {
    generations++;
    return route.fulfill({ json: { asset, modelId: "first-image" } });
  });
  await page.route("**/api/conversations/A/messages", route => {
    if (route.request().method() === "POST") {
      const row = route.request().postDataJSON();
      rows.push({ ...row, id: row.clientMessageId });
      return row.role === "assistant" ? route.abort() : route.fulfill({ status: 201, json: { data: row } });
    }
    historyReads++;
    return route.fulfill({ json: { data: rows } });
  });
  await page.route("**/api/conversations/A/messages/*", route => { lookups++; return route.abort(); });
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await draft(page).fill("Draw rain");
  await send(page).click();
  const warning = page.getByText(/暂时无法确认结果是否已保存到会话/);
  const image = page.getByTestId("generated-image");
  await expect(warning).toBeVisible();
  await expect(image).toBeVisible();
  const sidebar = await openRecentConversations(page);
  await sidebar.locator(".sidebar-chat-open").filter({ hasText: "Session B" }).click();
  await expect(page.getByText("assistant from B", { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
  const beforeReopening = historyReads;
  await sidebar.locator(".sidebar-chat-open").filter({ hasText: "Session A" }).click();
  await expect(page.getByTestId("message-list")).toContainText("图片生成完成 · first-image");
  await expect(warning).toHaveCount(0);
  await expect(image).toBeVisible();
  expect(historyReads).toBeGreaterThan(beforeReopening);
  expect(lookups).toBe(1);
  expect(generations).toBe(1);
  expect(rows.map(row => row.role)).toEqual(["user", "assistant"]);
});

test("a refused first send restores its tool and retries with the original invocation", async ({ page }) => {
  await open(page, true);
  const { gate, release } = deferred();
  await page.route("**/api/chat", async route => {
    const message = route.request().postDataJSON().messages.at(-1);
    await gate;
    await route.fulfill({ status: 400, json: { error: {
      code: "VALIDATION_ERROR", message: "Refused", details: { unsavedMessageId: message.id },
    } } });
  });
  await chooseFromSlashMenu(page, "知识检索");
  await draft(page).fill("Find release notes");
  const first = page.waitForRequest("**/api/chat");
  await send(page).click();
  const body = (await first).postDataJSON();
  try {
    expect(body.chatId).toBe("A");
    expect(body.messages.at(-1).metadata.invocation.tool.id).toBe("searchKnowledge");
    await expect(page.locator(".message-choices")).toContainText("知识检索");
    await expect(chosenWords(page)).toHaveCount(0);
  } finally { release(); }
  await expect(draft(page)).toHaveValue("Find release notes");
  await expect(chosenWords(page)).toHaveText(["知识检索"]);
  const retry = page.waitForRequest("**/api/chat");
  await send(page).click();
  const retried = (await retry).postDataJSON();
  expect(retried.chatId).toBe("A");
  expect(retried.messages.at(-1).metadata.invocation).toEqual(body.messages.at(-1).metadata.invocation);
});

test("failed compaction restores its focus before an inactive conversation is evicted", async ({ page }) => {
  await open(page);
  const { gate, release } = deferred();
  const chats = Array.from("ABCDEFGHI", id => ({ id, title: "Session " + id, lastMessageAt: now, messageCount: 2 }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats } }));
  await page.route("**/api/tools/run", async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "Cannot compact A" } } });
  });
  await chooseFromSlashMenu(page, "压缩上下文");
  await draft(page).fill("Keep the release criteria");
  const started = page.waitForRequest("**/api/tools/run");
  await page.getByRole("button", { name: "开始整理", exact: true }).click();
  await started;
  try {
    for (const { id } of chats.slice(1)) await switchTo(page, id);
    await draft(page).fill("Another draft");
  } finally { release(); }
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.draft.A") ?? "null")?.text)).toBe("Keep the release criteria");
  await expect(draft(page)).toHaveValue("Another draft");
  await expect(chosenWords(page)).toHaveCount(0);
  await switchTo(page, "A");
  await expect(draft(page)).toHaveValue("Keep the release criteria");
  await page.reload();
  await expect(draft(page)).toHaveValue("Keep the release criteria");
});
