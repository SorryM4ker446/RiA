import { expect, test, type Page } from "@playwright/test";
import { acceptConfirm } from "../helpers/confirm";
import { startDesktopWindow } from "../helpers/desktop-window";
import { chooseMenuAction } from "../helpers/row-menu";
import { chooseOption } from "../helpers/select";
import { openDocumentImport } from "../helpers/knowledge";
import { configureOfflineModels } from "../helpers/model-fixture";

// Let a response already on its way reach the renderer even after cancellation.
// This tests ownership of the result, independent of transport cancellation.
async function allowLateReads(page: Page, path: string) {
  await page.addInitScript(prefix => {
    const fetch = window.fetch.bind(window);
    window.fetch = (url, options) => typeof url === "string" && url.startsWith(prefix) && !options?.method
      ? fetch(url, { ...options, signal: undefined }) : fetch(url, options);
  }, path);
}

test("desktop document polling cannot restore a deleted document or overlap a focus read @desktop", async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    const name = "旧轮询.txt";
    expect(await page.evaluate(async filename => {
      const body = new FormData();
      body.set("file", new File(["A document for the isolated test workspace."], filename));
      return (await fetch("/api/documents", { method: "POST", body })).status;
    }, name)).toBe(201);
    await allowLateReads(page, "/api/documents");
    let reads = 0;
    await page.route("**/api/documents", async route => {
      const read = ++reads;
      if (read > 2) return route.continue();
      const snapshot = await (await route.fetch()).json();
      if (read === 2) await gate;
      await route.fulfill({ json: { ...snapshot, indexing: { running: read === 1, failed: null } } });
    });
    await page.goto(server.origin + "/knowledge?view=documents");
    const row = page.getByRole("link", { name, exact: true });
    await expect(row).toBeVisible();
    await expect.poll(() => reads).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await chooseMenuAction(page, name, "删除文档 " + name);
    expect(reads).toBe(2);
    await acceptConfirm(page, name);
    await expect(page.getByText("文档已删除。", { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(reads).toBe(3);
    const late = page.waitForResponse("**/api/documents");
    release();
    await (await late).finished();
    await expect(page.getByText("暂无导入文档。", { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(await page.evaluate(async () => (await (await fetch("/api/documents")).json()).data)).toEqual([]);
  } finally {
    release();
    await session.close();
  }
});

const asset = (id: string, image = false) => ({
  id, url: image ? "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" : "/clip.mp4",
  mediaType: image ? "image/gif" : "video/mp4", kind: "attachment", byteSize: 100,
  createdAt: new Date().toISOString(), referenceCount: 1, modelId: null, description: id,
});

test("desktop media placeholders appear together before cards enter in sequence @desktop", async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.route("**/api/media/library?*", async route => {
      await gate;
      await route.fulfill({ json: { data: [asset("one"), asset("two")], pageInfo: { nextCursor: null } } });
    });
    await page.goto(server.origin + "/media");
    const placeholders = page.locator(".media-grid > .skeleton");
    await expect(placeholders.last()).toBeVisible();
    const delays = await placeholders.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).animationDelay));
    expect(delays.length).toBeGreaterThan(1);
    expect(delays.every(delay => delay.split(",").every(value => parseFloat(value) === 0))).toBe(true);
    release();
    const cards = page.locator(".media-grid > article");
    await expect(cards).toHaveCount(2);
    await expect(placeholders).toHaveCount(0);
    await expect(cards.first()).toHaveCSS("animation-delay", "0s");
    expect(await cards.last().evaluate(node => parseFloat(getComputedStyle(node).animationDelay))).toBeGreaterThan(0);
  } finally {
    release();
    await session.close();
  }
});

test("desktop resumes an interrupted document index after restart and searches the completed version @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server } = session;
    await configureOfflineModels(session.page, { embedding: "openai/text-embedding-3-small" }, ["embedding"]);
    const name = "出行制度.md";
    const status = await session.page.evaluate(async filename => {
      const body = new FormData();
      const text = Array.from({ length: 40 }, (_, i) =>
        `第${i}条 ${i === 39 ? "费用核销" : "会议流程"} OFFLINE_EMBED_FAIL_AT=2 ${"说明".repeat(400)}`).join("\n\n");
      body.set("file", new File([text], filename));
      return (await fetch("/api/documents", { method: "POST", body })).status;
    }, name);
    expect(status).toBe(201);
    const stored = () => server.readRows("SELECT id FROM document_chunks WHERE vector IS NOT NULL");
    const requests = () => server.readRows("SELECT id FROM model_requests WHERE mode='embedding'").length;
    await session.page.goto(server.origin + "/knowledge?view=documents");
    const maintenance = session.page.getByTestId("index-maintenance");
    await maintenance.locator(":scope > summary").click();
    await expect(maintenance).toContainText("自动建立索引已停止");
    await expect(session.page.getByText("待处理 32/40", { exact: true })).toBeVisible();
    expect(stored()).toHaveLength(32);
    const charged = requests();
    await session.restart();
    await session.page.goto(server.origin + "/knowledge?view=documents");
    await expect.poll(() => stored().length).toBe(40);
    expect(requests()).toBe(charged + 1);
    const hits = await session.page.evaluate(async () => {
      const response = await fetch("/api/documents/search", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "出门办事的钱怎样领回来" }) });
      return (await response.json()).data;
    });
    expect(hits[0].snippet).toContain("第39条");
  } finally { await session.close(); }
});

test("stopping a desktop document batch shows the files that have already committed @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/knowledge?view=documents");
    await expect(page.getByText("暂无导入文档。", { exact: true })).toBeVisible();
    const form = await openDocumentImport(page);
    let posts = 0;
    await page.route("**/api/documents", route => {
      if (route.request().method() !== "POST" || ++posts === 1) return route.continue();
      return route.fulfill({ status: 429, headers: { "Retry-After": "60" }, json: { error: { message: "等待服务恢复" } } });
    });
    await page.getByLabel("选择知识文档").setInputFiles(["保存.txt", "等待.txt"].map(name => ({
      name, mimeType: "text/plain", buffer: Buffer.from("This file belongs in the isolated library."),
    })));
    await form.getByRole("button", { name: "导入 2 个文档" }).click();
    const batch = page.getByRole("region", { name: "批量导入", exact: true });
    await expect(batch.locator('[data-status="retrying"]')).toHaveCount(1);
    await batch.getByRole("button", { name: "停止" }).click();
    await expect(page.getByRole("link", { name: "保存.txt", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "等待.txt", exact: true })).toHaveCount(0);
    expect(posts).toBe(2);
  } finally { await session.close(); }
});

const unusedDetail = (id: string) => ({
  ...asset(id, true), referenceCount: 0, generation: null, sourceChat: null, references: [], usedByGenerations: [],
  messageReferenceCount: 0, generationReferenceCount: 0, regenerationUnavailable: null,
});

test("desktop removes a confirmed media deletion even when refreshing the library fails @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    let removed = false;
    await page.route("**/api/media/library?*", route => route.fulfill(removed
      ? { status: 503, json: { error: { message: "媒体列表读取失败" } } }
      : { json: { data: [unusedDetail("remove")], pageInfo: { nextCursor: null } } }));
    await page.route("**/api/media/remove/details", route => route.fulfill({ json: { data: unusedDetail("remove") } }));
    await page.route("**/api/media/remove", route => {
      removed = route.request().method() === "DELETE";
      return route.fulfill({ json: { data: { freedBytes: 100 } } });
    });
    await page.goto(server.origin + "/media");
    const row = page.getByRole("article", { name: "媒体 remove" });
    await row.getByRole("button", { name: "查看详情" }).click();
    await chooseMenuAction(page, "媒体详情", "删除资源");
    await page.getByRole("dialog", { name: "永久删除这个资源？" }).getByRole("button", { name: "确认永久删除" }).click();
    await expect(page.getByText("媒体列表读取失败", { exact: true }).first()).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally { await session.close(); }
});

test("desktop ignores a late failed media page after changing filters and returning to the original one @desktop", async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await allowLateReads(page, "/api/media/library");
    let allReads = 0;
    await page.route("**/api/media/library?*", async route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("cursor") === "old") {
        await gate;
        return route.fulfill({ status: 503, json: { error: { message: "过期分页失败" } } });
      }
      const data = query.get("type") === "video" ? [asset("clip")] : [asset(++allReads === 1 ? "original" : "latest", true)];
      await route.fulfill({ json: { data, pageInfo: { nextCursor: allReads === 1 ? "old" : null } } });
    });
    await page.goto(server.origin + "/media");
    await expect(page.getByRole("article", { name: "媒体 original" })).toBeVisible();
    const loadingMore = page.waitForRequest("**/api/media/library?*cursor=old");
    const more = page.getByRole("button", { name: "加载更多资源" });
    await more.click();
    await loadingMore;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const type = page.getByRole("combobox", { name: "媒体类型" });
    await chooseOption(type, "视频");
    await expect(page.getByRole("article", { name: "媒体 clip" })).toBeVisible();
    await chooseOption(type, "全部");
    await expect(page.getByRole("article", { name: "媒体 latest" })).toBeVisible();
    const late = page.waitForResponse("**/api/media/library?*cursor=old");
    release();
    await (await late).finished();
    await expect(page.getByText("过期分页失败")).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(page.getByRole("article", { name: "媒体 latest" })).toBeVisible();
    expect(allReads).toBe(2);
  } finally {
    release();
    await session.close();
  }
});

for (const { result, missing, switching, interrupted } of [
  { result: "keeps a surviving asset open" },
  { result: "closes a removed asset", missing: true },
  { result: "ignores a stale check after switching assets", missing: true, switching: true },
  { result: "reconciles a lost response without repeating the cleanup", missing: true, interrupted: true },
]) test(`desktop media cleanup refreshes the current filter and ${result} @desktop`, async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let finishCheck!: () => void;
  const check = new Promise<void>(resolve => { finishCheck = resolve; });
  try {
    const { page, server } = session;
    if (switching) await allowLateReads(page, "/api/media/kept/details");
    const queries: string[] = [];
    let cleaned = false;
    let attempts = 0;
    await page.route("**/api/media", route => route.fulfill({ json: { data: {
      assetCount: 2, totalBytes: 200, referencedCount: 1, unreferencedCount: 1, reclaimableCount: cleaned ? 0 : 1, graceHours: 24,
    } } }));
    await page.route("**/api/media/cleanup", async route => {
      attempts++;
      await gate;
      cleaned = true;
      if (interrupted) return route.abort("connectionreset");
      await route.fulfill({ json: { data: { removedCount: 1, freedBytes: 100, failedCount: 0 } } });
    });
    await page.route("**/api/media/library?*", route => {
      const query = new URL(route.request().url()).searchParams;
      const type = query.get("type")!;
      queries.push(type);
      const data = type === "image" ? [cleaned && missing ? asset("replacement", true) : unusedDetail("kept")] : [asset("other")];
      return route.fulfill({ json: { data, pageInfo: { nextCursor: cleaned ? "fresh" : null } } });
    });
    await page.route("**/api/media/kept/details", async route => {
      if (cleaned && switching) await check;
      await route.fulfill(cleaned && missing
        ? { status: 404, json: { error: { code: "NOT_FOUND", message: "已清理" } } }
        : { json: { data: unusedDetail("kept") } });
    });
    await page.route("**/api/media/replacement/details", route => route.fulfill({ json: { data: unusedDetail("replacement") } }));
    await page.goto(server.origin + "/media");
    await expect(page.getByRole("article", { name: "媒体 other" })).toBeVisible();
    await page.getByText("磁盘占用与清理", { exact: true }).click();
    const cleanup = page.getByRole("button", { name: "清理未使用媒体" });
    await cleanup.click();
    const cleaning = page.waitForRequest("**/api/media/cleanup");
    await acceptConfirm(page);
    await cleaning;
    await chooseOption(page.getByRole("combobox", { name: "媒体类型" }), "图片");
    await expect(cleanup).toBeDisabled();
    await page.getByRole("article", { name: "媒体 kept" }).getByRole("button", { name: "查看详情" }).click();
    const detail = page.getByRole("region", { name: "媒体详情" });
    await expect(detail).toContainText("kept");
    const refreshed = page.waitForResponse("**/api/media/library?*");
    const checking = page.waitForRequest("**/api/media/kept/details");
    release();
    await (await refreshed).finished();
    await checking;
    await expect(page.locator(".media-grid[aria-busy=false]")).toBeVisible();
    expect(queries).toEqual(["all", "image", "image"]);
    if (switching) {
      await detail.getByRole("button", { name: "关闭详情" }).click();
      await page.getByRole("article", { name: "媒体 replacement" }).getByRole("button", { name: "查看详情" }).click();
      await expect(detail).toContainText("replacement");
      const late = page.waitForResponse("**/api/media/kept/details");
      finishCheck();
      expect((await late).status()).toBe(404);
      await expect(detail).toContainText("replacement");
      await detail.getByRole("button", { name: "关闭详情" }).click();
    } else if (missing) await expect(detail).toBeHidden();
    else {
      await expect(detail).toContainText("kept");
      await detail.getByRole("button", { name: "关闭详情" }).click();
    }
    await expect(page.getByRole("article", { name: "媒体 other" })).toHaveCount(0);
    const next = page.waitForRequest("**/api/media/library?*");
    await page.getByRole("button", { name: "加载更多资源" }).click();
    const query = new URL((await next).url()).searchParams;
    expect([query.get("type"), query.get("cursor")]).toEqual(["image", "fresh"]);
    expect(attempts).toBe(1);
  } finally {
    release();
    finishCheck();
    await session.close();
  }
});
