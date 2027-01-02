import { expect, test } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { chooseMenuAction } from "../helpers/row-menu";

test("desktop scopes overview actions to the current search and submits with the pending status filter @desktop", async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    const rows = Array.from({ length: 6 }, (_, i) => ({
      id: String(i), key: `旧词${i}`, value: "原文", confirmed: true, source: "manual", updatedAt: new Date().toISOString(),
    }));
    let holdFilter = true;
    await page.route("**/api/knowledge?**", async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("limit") !== "25") return route.continue();
      if (params.get("q") === "新词") return route.fulfill({ status: 503, json: { error: { message: "条目检索暂不可用" } } });
      if (params.get("view") === "candidates") {
        if (holdFilter) { holdFilter = false; await gate; }
        return route.fulfill({ json: { data: [] } });
      }
      await route.fulfill({ json: { data: rows } });
    });
    await page.route("**/api/documents/search", route => route.fulfill({ json: { data: [] } }));
    await page.goto(server.origin + "/knowledge");
    const overview = page.getByRole("textbox", { name: "搜索知识库" });
    const entries = page.locator(".knowledge-entry-row");
    await expect(entries).toHaveCount(5);
    await overview.fill("旧词");
    await expect(entries).toHaveCount(6);
    await overview.fill("新词");
    const documents = page.waitForResponse("**/api/documents/search");
    await overview.press("Enter");
    await documents;
    await expect(page.getByText("条目检索暂不可用")).toBeVisible();
    await expect(entries).toHaveCount(0);
    await overview.press("Escape");
    await expect(entries).toHaveCount(5);
    await page.goto(server.origin + "/knowledge?view=entries");
    await expect(entries).toHaveCount(6);
    const read = () => page.waitForRequest(request => request.url().includes("/api/knowledge?limit=25"));
    const filter = read();
    await page.getByRole("combobox", { name: "知识确认状态" }).click();
    await page.getByRole("option", { name: "待确认", exact: true }).click();
    expect(new URL((await filter).url()).searchParams.get("view")).toBe("candidates");
    const submitted = read();
    await page.getByRole("textbox", { name: "搜索条目" }).press("Enter");
    expect(new URL((await submitted).url()).searchParams.get("view")).toBe("candidates");
    release();
    await expect(entries).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "知识确认状态" })).toContainText("待确认");
  } finally { release(); await session.close(); }
});

test("desktop keeps an unsaved entry and its selection when a switch, filter or page change is declined @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: String(i), key: `条目${i}`, value: `原文${i}`, confirmed: true, source: "manual", updatedAt: new Date().toISOString(),
    }));
    await page.route("**/api/knowledge?**", route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("limit") !== "25") return route.continue();
      return route.fulfill({ json: params.has("cursor")
        ? { data: rows.slice(-1) } : { data: rows.slice(0, -1), pageInfo: { nextCursor: "next" } } });
    });
    await page.goto(server.origin + "/knowledge?view=entries");
    await chooseMenuAction(page, "条目9", "编辑 条目9");
    const editor = page.getByRole("textbox", { name: "修改这个条目的内容" });
    await editor.fill("尚未保存的内容");
    await editor.evaluate((field: HTMLTextAreaElement) => {
      field.scrollIntoView({ block: "center", behavior: "instant" });
      field.setSelectionRange(1, 4);
    });
    const scroll = () => page.locator(".workspace-content").evaluate(el => el.scrollTop);
    const top = await scroll();
    expect(top).toBeGreaterThan(0);
    const dialog = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
    async function decline() {
      await dialog.getByRole("button", { name: "取消" }).click();
      await expect(editor).toBeFocused();
      await expect(editor).toBeInViewport({ ratio: 1 });
      await expect(editor).toHaveValue("尚未保存的内容");
      expect(await editor.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd])).toEqual([1, 4]);
    }
    await chooseMenuAction(page, "条目10", "编辑 条目10");
    await decline();
    expect(await scroll()).toBe(top);
    // Switching to a distant row moves the editor off screen before the
    // prompt opens. Restoring focus alone would leave the selection hidden.
    await chooseMenuAction(page, "条目0", "编辑 条目0");
    await expect(dialog).toBeVisible();
    await expect(editor).not.toBeInViewport();
    await decline();
    const next = page.getByRole("button", { name: "下一页", exact: true });
    await next.click();
    await decline();
    const search = page.getByRole("textbox", { name: "搜索条目" });
    await search.fill("新搜索");
    await decline();
    await expect(search).toHaveValue("");
    await page.getByRole("combobox", { name: "知识确认状态" }).click();
    await page.getByRole("option", { name: "待确认", exact: true }).click();
    await decline();
    await next.click();
    await dialog.getByRole("button", { name: "放弃更改" }).click();
    await expect(page.getByRole("heading", { name: "条目11", exact: true })).toBeVisible();
    await expect(editor).toHaveCount(0);
  } finally { await session.close(); }
});

test("desktop ignores late entry searches after clearing or returning to the applied query and retains a failed edit @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    for (const key of ["记录甲", "记录乙"]) {
      expect((await browserApi(page, "/api/knowledge", "POST", { key, value: "初始值" })).status).toBe(201);
    }
    await page.goto(server.origin + "/knowledge?view=entries");
    const search = page.getByRole("textbox", { name: "搜索条目" });
    const rows = page.locator(".knowledge-entry-row");
    await expect(rows).toHaveCount(2);
    // Let the transport deliver the obsolete response even after cancellation.
    await page.evaluate(() => {
      const fetch = window.fetch;
      window.fetch = (url, init) => fetch(url, String(url).includes("q=slow") ? { ...init, signal: null } : init);
    });
    for (const applied of ["", "记录甲"]) {
      if (applied) {
        await search.fill(applied);
        await expect(rows).toHaveCount(1);
      }
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/knowledge?**q=slow", async route => {
        await gate;
        await route.fulfill(applied ? { status: 500, json: { error: { message: "旧请求失败" } } } : { json: { data: [] } });
      }, { times: 1 });
      const requested = page.waitForRequest("**/api/knowledge?**q=slow");
      await search.fill("slow");
      await requested;
      const late = page.waitForResponse("**/api/knowledge?**q=slow");
      try { await search.fill(applied); } finally { release(); }
      await (await late).finished();
      await expect(rows).toHaveCount(applied ? 1 : 2);
      await expect(page.getByText("旧请求失败")).toHaveCount(0);
    }
    await chooseMenuAction(page, "记录甲", "编辑 记录甲");
    const editor = page.getByRole("textbox", { name: "修改这个条目的内容" });
    const save = page.getByRole("button", { name: "保存", exact: true });
    await editor.fill("修订稿");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/knowledge/*", async route => {
      await gate;
      await route.fulfill({ status: 503, json: { error: { message: "条目保存未完成" } } });
    }, { times: 1 });
    try {
      await save.click();
      await expect(editor).toBeDisabled();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    } finally { release(); }
    await expect(page.getByText("条目保存未完成", { exact: true })).toBeVisible();
    await expect(editor).toHaveValue("修订稿");
    await save.click();
    await expect(rows).toContainText("修订稿");
    await expect(editor).toHaveCount(0);
    expect(await browserData(page, "/api/knowledge?q=记录甲")).toMatchObject([{ key: "记录甲", value: "修订稿" }]);
  } finally { await session.close(); }
});

test("a new search follows the visible filter after a failed filter change @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.route("**/api/knowledge?**", async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("view") === "candidates" && params.get("limit") === "25") {
        return route.fulfill({ status: 503, json: { error: { message: "筛选暂不可用" } } });
      }
      return route.continue();
    });
    await page.goto(server.origin + "/knowledge?view=entries");
    const filter = page.getByRole("combobox", { name: "知识确认状态" });
    await filter.click();
    await page.getByRole("option", { name: "待确认", exact: true }).click();
    await expect(page.getByText("筛选暂不可用")).toBeVisible();
    await expect(filter).toContainText("全部条目");
    const search = page.getByRole("textbox", { name: "搜索条目" });
    const read = page.waitForRequest(request => new URL(request.url()).searchParams.get("q") === "next");
    await search.fill("next");
    await search.press("Enter");
    expect(new URL((await read).url()).searchParams.get("view")).toBe("all");
  } finally { await session.close(); }
});
