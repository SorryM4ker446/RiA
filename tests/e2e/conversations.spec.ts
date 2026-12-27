import { test as base, expect, type Page } from "@playwright/test";
import { NO_CREDENTIAL_STATE, localHostOrigin, openWorkspace } from "../helpers/workspace-entry";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandaloneServer } from "../helpers/standalone-server";
import { browserApi, browserData } from "../helpers/browser-api";
import { chooseOption } from "../helpers/select";
import { configureOfflineModels } from "../helpers/model-fixture";
import { openRecentConversations } from "../helpers/conversations";
import { chatTitle } from "../helpers/chat-header";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});
async function register(page: Page, origin: string) {
  // The workspace has no login: the run's access cookie is already active.
  await openWorkspace(page, origin);
}
async function create(page: Page, title: string) {
  const result = await browserApi(page, "/api/conversations", "POST", { title });
  expect(result.status).toBe(201);
  return result.body.data.id as string;
}
async function manage(page: Page, origin: string) {
  await page.goto(`${origin}/conversations`);
  await expect(page.getByLabel("搜索标题和消息正文")).toBeEnabled();
}
/** Filters apply as typing pauses; Enter applies them at once. */
async function filter(page: Page) {
  const response = page.waitForResponse(response => response.url().includes("/api/conversations?") && response.request().method() === "GET");
  await page.getByLabel("搜索标题和消息正文").press("Enter");
  await response;
  await expect(page.getByLabel("搜索标题和消息正文")).toBeEnabled();
}

test("project chats keep their selection, move after a workspace change, and exit in place", async ({ page, app }) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-conversation-projects-")));
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await register(page, app.origin);
    async function grant(label: string) {
      const path = join(root, label);
      mkdirSync(path);
      const response = await browserApi(page, "/api/directory-grants", "POST", { path, label });
      expect(response.status).toBe(201);
      return response.body.data.id as string;
    }
    const ria = await grant("RiA"), blog = await grant("Blog-Studio");
    await grant("Yume");
    const existing = await create(page, "项目已有会话");
    await browserApi(page, `/api/conversations/${existing}`, "PATCH", { workspaceGrantId: blog });
    const ordinary = await create(page, "普通对话");
    const firstRia = await create(page, "RiA 首条会话");
    await manage(page, app.origin);
    const sidebar = await openRecentConversations(page);
    const projects = sidebar.getByRole("region", { name: "项目", exact: true });
    const riaGroup = projects.getByRole("region", { name: "RiA", exact: true });
    const blogGroup = projects.getByRole("region", { name: "Blog-Studio", exact: true });
    const riaHeader = riaGroup.getByRole("button", { name: "RiA", exact: true });
    const blogHeader = blogGroup.getByRole("button", { name: "Blog-Studio", exact: true });
    const riaPlus = riaGroup.getByRole("button", { name: "在 RiA 中新建会话" });
    const blogPlus = blogGroup.getByRole("button", { name: "在 Blog-Studio 中新建会话" });
    const ordinaryGroup = sidebar.getByRole("region", { name: "会话", exact: true });
    await expect(riaGroup).toHaveCount(0);
    await expect(projects.getByRole("region", { name: "Yume", exact: true })).toHaveCount(0);
    await ordinaryGroup.getByRole("button", { name: "RiA 首条会话", exact: true }).click();
    await expect(chatTitle(page)).toHaveText("RiA 首条会话");
    const enters = page.evaluate(key => new Promise<boolean>(resolve => {
      document.addEventListener("transitionrun", function check(event) {
        if (event.propertyName !== "height" || (event.target as HTMLElement).dataset.removalKey !== key) return;
        document.removeEventListener("transitionrun", check);
        resolve(true);
      });
    }), `workspace:${ria}`);
    await page.getByRole("button", { name: /工作区：/ }).click();
    await page.getByRole("menuitemradio", { name: /RiA/ }).click();
    expect(await enters).toBe(true);
    await expect(riaHeader).toHaveAttribute("aria-expanded", "true");
    expect((await browserData(page, `/api/conversations/${firstRia}`)).workspaceGrantId).toBe(ria);
    await ordinaryGroup.getByRole("button", { name: "普通对话", exact: true }).click();
    await expect(chatTitle(page)).toHaveText("普通对话");
    await expect(riaPlus).toHaveCSS("opacity", "0");
    await riaHeader.focus();
    await page.keyboard.press("Tab");
    await expect(riaPlus).toBeFocused();
    await expect(riaPlus).toHaveCSS("opacity", "1");
    await expect(blogPlus).toHaveCSS("opacity", "0");
    const createResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/conversations" && response.request().method() === "POST");
    await riaPlus.click();
    const created = (await (await createResponse).json()).data;
    expect(created.workspaceGrantId).toBe(ria);
    await expect(page).toHaveURL(/\/chat$/);
    await expect(riaGroup.locator(`[data-removal-key="${created.id}"] .sidebar-chat-open`)).toHaveAttribute("aria-current", "true");
    await expect(riaHeader).not.toHaveAttribute("aria-current", /.+/);
    await expect(riaHeader).toHaveAttribute("aria-expanded", "true");
    await blogHeader.hover();
    await expect(riaPlus).toHaveCSS("opacity", "0");
    await expect(blogPlus).toHaveCSS("opacity", "1");

    const switcher = page.getByRole("button", { name: "工作区：RiA", exact: true });
    await switcher.click();
    // Production CSS can express the same duration in seconds. Observe the
    // layout animation at the move, even when it finishes before the next poll.
    const moveDurations = await page.evaluateHandle(({ project, chat }) => {
      document.documentElement.style.setProperty("--dur-base", ".25s");
      const durations: number[] = [];
      const observer = new MutationObserver(() => {
        if (!document.querySelector(`[data-removal-key="workspace:${project}"] [data-removal-key="${chat}"]`)) return;
        observer.disconnect();
        const rows = document.querySelectorAll("[data-conversation-layout], .sidebar-chat-row");
        for (const row of rows) for (const { effect } of row.getAnimations()) {
          if (effect instanceof KeyframeEffect && effect.getKeyframes().some(frame => "translate" in frame)) {
            durations.push(Number(effect.getTiming().duration));
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return durations;
    }, { project: blog, chat: created.id });
    await page.getByRole("menuitemradio", { name: /Blog-Studio/ }).click();
    await expect(blogHeader).not.toHaveAttribute("aria-current", /.+/);
    await expect(blogHeader).toHaveAttribute("aria-expanded", "true");
    await expect(riaGroup.locator(".sidebar-chat-open")).toHaveText(["RiA 首条会话"]);
    const current = blogGroup.locator(".sidebar-chat-open[aria-current=true]");
    await expect(current).toBeVisible();
    expect(await moveDurations.jsonValue()).toContain(250);
    await moveDurations.dispose();
    await page.evaluate(() => document.documentElement.style.removeProperty("--dur-base"));
    expect((await browserData(page, `/api/conversations/${created.id}`)).workspaceGrantId).toBe(blog);

    await current.hover();
    await blogGroup.locator(`[data-removal-key="${created.id}"] .sidebar-chat-actions`).click();
    await page.getByRole("menuitem", { name: "删除", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(blogGroup.locator(`[data-removal-key="${created.id}"]`)).toHaveCount(0);
    await expect(chatTitle(page)).toHaveText("项目已有会话");
    await expect(blogGroup.getByRole("button", { name: "项目已有会话", exact: true })).toBeFocused();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await blogHeader.click();
    await expect(blogGroup.locator(".sidebar-chat-fold")).toHaveCSS("transition-duration", "0s");
    await expect(blogHeader).toHaveAttribute("aria-expanded", "false");
    await page.reload();
    await expect(blogHeader).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("link", { name: "首页", exact: true }).hover();
    await expect(blogPlus).toHaveCSS("opacity", "0");
    await expect(ordinaryGroup.getByRole("button", { name: "普通对话", exact: true })).toBeVisible();

    await sidebar.getByRole("link", { name: "管理全部会话" }).click();
    const workspaceFilter = page.getByRole("combobox", { name: "按工作区筛选" });
    await chooseOption(workspaceFilter, "Blog-Studio");
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(page.getByRole("article").first()).toHaveAccessibleName("项目已有会话");
    await chooseOption(workspaceFilter, "无工作区");
    await expect(page.getByRole("article").first()).toHaveAccessibleName("普通对话");
    await page.getByRole("checkbox", { name: "选择 普通对话", exact: true }).check();
    await page.getByRole("button", { name: "删除所选", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "确认永久删除", exact: true }).click();
    await expect(ordinaryGroup.getByRole("button", { name: "普通对话", exact: true })).toHaveCount(0);
    await expect(page.getByRole("article")).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "搜索标题和消息正文" })).toBeFocused();
    expect((await browserApi(page, `/api/conversations/${ordinary}`)).status).toBe(404);

    await chooseOption(workspaceFilter, "Blog-Studio");
    await expect(page.getByRole("article")).toHaveCount(1);
    const composing = page.getByLabel("搜索标题和消息正文");
    await composing.focus();
    await composing.dispatchEvent("compositionstart");
    await composing.fill("项");
    const incompleteQueries: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/conversations" && url.searchParams.get("q") === "项") incompleteQueries.push(request.url());
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const exits = page.evaluate(key => new Promise<boolean>(resolve => {
      const target = document.querySelector<HTMLElement>(`[data-removal-key="${CSS.escape(key)}"]`);
      if (!target) { resolve(false); return; }
      const observer = new MutationObserver(() => {
        if (!target.inert && target.isConnected) return;
        observer.disconnect();
        resolve(target.isConnected && target.getAnimations().some(animation => animation.playState === "running"));
      });
      observer.observe(target.parentElement!, { subtree: true, childList: true, attributes: true, attributeFilter: ["inert"] });
    }), `workspace:${blog}`);
    expect((await browserApi(page, `/api/directory-grants/${blog}`, "DELETE")).status).toBe(200);
    expect(await exits).toBe(true);
    await expect(blogGroup).toHaveCount(0);
    await expect(workspaceFilter).toContainText("全部");
    await expect(page.locator(".conversation-results")).toHaveAttribute("aria-busy", "false");
    await expect(composing).toHaveValue("项");
    expect(incompleteQueries).toEqual([]);
    await composing.clear();
    await composing.dispatchEvent("compositionend");
    await expect(ordinaryGroup.getByRole("button", { name: "项目已有会话", exact: true })).toBeVisible();
    expect((await browserData(page, `/api/conversations/${existing}`)).workspaceGrantId).toBeNull();
    const ordinaryResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/conversations" && response.request().method() === "POST");
    await ordinaryGroup.getByRole("button", { name: "新会话", exact: true }).click();
    const unscoped = (await (await ordinaryResponse).json()).data;
    expect(unscoped.workspaceGrantId).toBeNull();
    await expect(ordinaryGroup.locator(`[data-removal-key="${unscoped.id}"] .sidebar-chat-open`)).toHaveAttribute("aria-current", "true");

    await riaGroup.getByRole("button", { name: "RiA 首条会话", exact: true }).click();
    await expect(chatTitle(page)).toHaveText("RiA 首条会话");
    const riaWorkspace = page.getByRole("button", { name: "工作区：RiA", exact: true });
    await riaWorkspace.click();
    await page.getByRole("menuitemradio", { name: "不使用工作区", exact: true }).click();
    await expect(projects).toHaveCount(0);
    await expect(ordinaryGroup.getByRole("button", { name: "RiA 首条会话", exact: true })).toHaveAttribute("aria-current", "true");
    await page.getByRole("button", { name: /工作区：/ }).click();
    await expect(page.getByRole("menuitemradio", { name: /RiA/ })).toBeVisible();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("expanding a project loads its own history beyond the sidebar page and scrolls within the group", async ({ page, app }) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-project-scroll-")));
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await register(page, app.origin);
    // Seed from the manager so the chat page cannot auto-select the first project conversation.
    await manage(page, app.origin);
    const result = await browserApi(page, "/api/directory-grants", "POST", { label: "RiA", path: root });
    expect(result.status).toBe(201);
    const workspaceId = result.body.data.id;
    for (let i = 0; i < 33; i++) {
      const response = await browserApi(page, "/api/conversations", "POST", { title: `项目记录 ${i + 1}`, workspaceGrantId: workspaceId });
      expect(response.status).toBe(201);
    }
    for (let i = 0; i < 32; i++) await create(page, `更新的普通对话 ${i + 1}`);
    const sidebar = await openRecentConversations(page);
    const project = sidebar.getByRole("region", { name: "RiA", exact: true });
    const header = project.getByRole("button", { name: "RiA", exact: true });
    const projectResponse = (older: boolean) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/conversations" && url.searchParams.get("workspace") === `id:${workspaceId}`
        && url.searchParams.get("group") === "project" && url.searchParams.has("cursor") === older;
    });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(project.locator(".sidebar-chat-open")).toHaveCount(0);
    const firstPage = projectResponse(false);
    await header.click();
    expect((await firstPage).status()).toBe(200);
    const scroller = project.locator(".sidebar-chat-group-scroll");
    await expect(scroller).toHaveAttribute("data-edges", "bottom");
    const ordinary = sidebar.getByRole("region", { name: "会话", exact: true }).getByRole("button", { name: "新会话", exact: true });
    await expect(ordinary).toBeInViewport();
    const geometry = async () => ({
      heading: (await header.boundingBox())!.y,
      ordinary: (await ordinary.boundingBox())!.y,
      railScroll: await sidebar.locator(".sidebar-chats-scroll").evaluate(node => node.scrollTop),
    });
    // Wait until the expansion is complete before measuring the fixed headings.
    await expect.poll(() => project.locator(".sidebar-chat-fold").evaluate(node => node.getBoundingClientRect().height)).toBe(115);
    const before = await geometry();
    const rows = project.locator(".sidebar-chat-open");
    const progress = project.locator(".sidebar-chat-paging-progress");
    const spinner = progress.locator("svg");
    await expect(rows).toHaveCount(30);
    await expect(spinner).toHaveCSS("animation-name", "none");
    await expect(project.getByRole("button", { name: "加载更早会话", exact: true })).toHaveCount(0);
    const viewportBefore = await scroller.boundingBox();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/api\/conversations\?/, async route => {
      const { searchParams } = new URL(route.request().url());
      if (searchParams.get("workspace") === `id:${workspaceId}` && searchParams.has("cursor")) await held;
      await route.continue();
    });
    let lastRowDuring;
    try {
      const nextPage = projectResponse(true);
      await scroller.hover();
      await page.mouse.wheel(0, 1_800);
      await expect(scroller).toHaveAttribute("aria-busy", "true");
      await expect(progress).toHaveCSS("opacity", "1");
      await expect(spinner).toHaveCSS("animation-name", "spinner-turn");
      await expect(rows).toHaveCount(30);
      expect(await scroller.boundingBox()).toEqual(viewportBefore);
      lastRowDuring = await rows.nth(29).boundingBox();
      expect(await geometry()).toEqual(before);
      release();
      expect((await nextPage).status()).toBe(200);
    } finally { release(); }
    await expect(rows).toHaveCount(33);
    await expect(scroller).not.toHaveAttribute("aria-busy", "true");
    await expect(progress).toHaveCSS("opacity", "0");
    await expect(spinner).toHaveCSS("animation-name", "none");
    await expect(scroller).toHaveAttribute("data-edges", /top/);
    expect(await rows.nth(29).boundingBox()).toEqual(lastRowDuring);
    expect(await geometry()).toEqual(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resetting an empty result allows the same filter to be selected again", async ({ page, app }) => {
  await register(page, app.origin);
  await create(page, "未归档的会话");
  await manage(page, app.origin);
  const state = page.getByLabel("会话状态");
  const rows = page.getByRole("article");
  const empty = page.getByText("没有符合条件的会话。", { exact: true });
  await expect(rows).toHaveCount(1);
  await chooseOption(state, "已归档");
  await expect(empty).toBeVisible();
  await page.locator(".empty-state").getByRole("button", { name: "重置", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await chooseOption(state, "已归档");
  await expect(empty).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test("compact conversation rows keep actions accessible at desktop and mobile sizes", async ({ page, app }) => {
  const errors: string[] = [], consoleErrors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await register(page, app.origin);
  for (let i = 0; i < 8; i++) await create(page, `${i + 1} · 工作记录与项目讨论`);
  await page.setViewportSize({ width: 1440, height: 960 });
  await manage(page, app.origin);
  await expect(page).toHaveTitle(/RiA/);
  await expect(page.getByRole("heading", { name: "会话管理", exact: true })).toBeVisible();
  const row = page.getByRole("article").first();
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(80);
  await expect(row.getByRole("button")).toHaveCount(3);
  expect((await page.locator(".conversation-filters").boundingBox())!.height).toBeLessThanOrEqual(50);
  const more = row.getByRole("button", { name: /更多操作/ });
  await more.click(); await expect(page.getByRole("menuitem", { name: "导出 Markdown" })).toBeVisible();
  await page.keyboard.press("Escape"); await expect(more).toBeFocused();
  await more.click(); await page.getByRole("menuitem", { name: "编辑标签" }).click();
  await expect(row.getByLabel("标签（逗号分隔）")).toBeFocused();
  await row.getByRole("button", { name: "取消", exact: true }).click(); await expect(more).toBeFocused();
  const dir = join(tmpdir(), "ria-template-management-qa"); await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, "conversations-dark.png"), animations: "disabled" });
  await page.evaluate(() => { localStorage.setItem("ui:theme", "light"); }); await page.reload();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.screenshot({ path: join(dir, "conversations-light.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await more.click(); await expect(page.getByRole("menuitem", { name: "归档", exact: true })).toBeVisible();
  const menuBounds = (await page.getByRole("menu").boundingBox())!;
  expect(menuBounds.x).toBeGreaterThanOrEqual(0); expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await page.screenshot({ path: join(dir, "conversations-mobile.png"), animations: "disabled" });
  await expect(page.locator("nextjs-portal")).toHaveCount(0);
  expect(errors).toEqual([]); expect(consoleErrors).toEqual([]);
  expect(app.providerCalls).toHaveLength(0);
});

test("search controls keep their appearance during reads and ignore obsolete status results", async ({ page, app }) => {
  await register(page, app.origin);
  await create(page, "仍在进行的讨论");
  const archived = await create(page, "已经归档的讨论");
  await browserApi(page, `/api/conversations/${archived}`, "PATCH", { archived: true });
  await manage(page, app.origin);
  const search = page.getByLabel("搜索标题和消息正文");
  const state = page.getByLabel("会话状态");
  const appearance = () => search.evaluate(node => {
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return { opacity: style.opacity, color: style.color, background: style.backgroundColor, x: box.x, y: box.y, width: box.width, height: box.height };
  });
  const baseline = await appearance();
  let gate: Promise<void> | null = null;
  let reads = 0;
  await page.route("**/api/conversations?*", async route => {
    const wait = gate; reads++;
    const response = await route.fetch();
    if (wait) await wait;
    await route.fulfill({ response });
  });
  // Typing filters on its own; clearing the filter is offered once there is one.
  for (const action of ["输入", "重置", "已归档"]) {
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    const previousReads = reads;
    if (action === "已归档") await chooseOption(state, "已归档");
    else if (action === "输入") await search.fill("讨论");
    else await page.getByRole("button", { name: action, exact: true }).click();
    await expect.poll(() => reads).toBeGreaterThan(previousReads);
    await expect(search).toBeEnabled(); await expect(state).toBeEnabled();
    expect(await appearance()).toEqual(baseline);
    const completed = page.waitForResponse(response => response.url().includes("/api/conversations?") && (action !== "已归档" || new URL(response.url()).searchParams.get("state") === "archived"));
    gate = null;
    if (action === "已归档") {
      // A newer filter finishes before the held archived response arrives.
      await chooseOption(state, "全部");
      await expect(page.getByRole("article")).toHaveCount(2);
    }
    release(); await completed;
    await expect(page.getByRole("button", { name: "置顶", exact: true }).first()).toBeEnabled();
  }
  await expect(state).toContainText("全部");
  await expect(page.getByRole("article")).toHaveCount(2);
  expect(await appearance()).toEqual(baseline);
});

test("refocusing retries a failed conversation list independently of the sidebar", async ({ page, app }) => {
  await register(page, app.origin);
  await create(page, "重新读取");
  let fail = true;
  await page.route(url => url.pathname === "/api/conversations", route => {
    if (fail || !new URL(route.request().url()).searchParams.has("state")) {
      return route.fulfill({ status: 503, json: {} });
    }
    return route.continue();
  });
  await manage(page, app.origin);
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  fail = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("article", { name: "重新读取" })).toBeVisible();
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
});

test("conversation filters wait for composition to end before debouncing or accepting Enter", async ({ page, app }) => {
  await page.clock.install();
  await register(page, app.origin);
  await create(page, "東京旅行");
  await manage(page, app.origin);
  await expect(page.getByRole("article", { name: "東京旅行" })).toBeVisible();
  await page.clock.pauseAt(Date.now() + 1000);
  const reads: string[][] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/conversations" && url.searchParams.has("q")) {
      reads.push([url.searchParams.get("q")!, url.searchParams.get("tag") ?? ""]);
    }
  });
  const search = page.getByLabel("搜索标题和消息正文");
  const tag = page.getByLabel("标签筛选");
  for (const [field, text] of [[search, "東京"], [tag, "旅行"]] as const) {
    await field.focus();
    await field.dispatchEvent("compositionstart");
    await field.fill(text);
    await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await page.clock.runFor(300);
    await field.dispatchEvent("compositionend", { data: text });
    await page.clock.runFor(299);
    expect(reads).toHaveLength(field === search ? 0 : 1);
    if (field === search) await page.clock.runFor(1);
    else await field.press("Enter");
    await expect.poll(() => reads.length).toBe(field === search ? 1 : 2);
  }
  await page.clock.runFor(300);
  await expect(page.getByText("没有符合条件的会话。", { exact: true })).toBeVisible();
  expect(reads).toEqual([["東京", ""], ["東京", "旅行"]]);
});

test("conversation times and language update without losing selection or a tag draft", async ({ page, app }) => {
  await page.clock.install();
  await register(page, app.origin);
  await create(page, "编辑中的会话");
  await manage(page, app.origin);
  const row = page.getByRole("article", { name: "编辑中的会话" });
  const time = row.locator("time");
  await row.getByRole("checkbox").check();
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "编辑标签" }).click();
  const draft = row.getByRole("textbox");
  await draft.fill("尚未保存");
  const originalTitle = await time.getAttribute("title");
  await page.clock.fastForward(60_000);
  await expect(time).toHaveText(/1\s*分钟前/);
  await expect(draft).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: "ui:locale", newValue: "en-US" })));
  await expect(row.getByRole("checkbox", { name: "Select 编辑中的会话" })).toBeChecked();
  await expect(row.getByLabel("Tags (comma-separated)")).toHaveValue("尚未保存");
  await expect(draft).toBeFocused();
  await expect(time).toHaveText("1 minute ago");
  const englishTitle = await time.evaluate(node => new Date(node.getAttribute("datetime")!).toLocaleString("en-US", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }));
  expect(englishTitle).not.toBe(originalTitle);
  await expect(time).toHaveAttribute("title", englishTitle);
});

test("a pin finishing after the search changes cannot reload its old query", async ({ page, app }) => {
  await page.clock.install();
  await register(page, app.origin);
  const id = await create(page, "原先讨论");
  await create(page, "最新讨论");
  await manage(page, app.origin);
  const search = page.getByLabel("搜索标题和消息正文");
  const original = page.getByRole("article", { name: "原先讨论" });
  const current = page.getByRole("article", { name: "最新讨论" });
  await expect(original).toBeVisible();
  await expect(current).toBeVisible();
  await search.fill("原先");
  await filter(page);
  await expect(current).toHaveCount(0);
  await expect(original.getByRole("button", { name: "置顶", exact: true })).toBeEnabled();

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/conversations/${id}`, async route => {
    if (route.request().method() === "PATCH") await gate;
    await route.continue();
  });
  const pin = page.waitForRequest(request => request.method() === "PATCH" && request.url().endsWith(`/api/conversations/${id}`));
  const queries: (string | null)[] = [];
  try {
    // Hold the typing delay until the row action has actually started.
    await page.clock.pauseAt(Date.now() + 1000);
    await search.fill("最新");
    await original.getByRole("button", { name: "置顶", exact: true }).click();
    expect((await pin).postDataJSON()).toEqual({ pinned: true });
    await page.clock.runFor(300);
    await expect(current).toBeVisible();
    await expect(original).toHaveCount(0);
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/conversations" && url.searchParams.has("state")) queries.push(url.searchParams.get("q"));
    });
  } finally { release(); await page.clock.resume(); }
  await expect(search).toBeEnabled();
  await expect(current.getByRole("button", { name: "置顶", exact: true })).toBeEnabled();
  await expect(original).toHaveCount(0);
  expect(queries).toContain("最新");
  expect(queries.filter(q => q !== "最新")).toEqual([]);
  expect((await browserData(page, `/api/conversations/${id}`)).pinned).toBe(true);
});

test("conversation search, pinning, tags and archive restoration survive browser and service restart", { tag: "@integration" }, async ({ page, app }) => {
  await register(page, app.origin);
  const id = await create(page, "旅行记录");
  await browserApi(page, `/api/conversations/${id}/messages`, "POST", { role: "user", content: "早期月光旅行路线" });
  await create(page, "其他会话");
  await page.reload();
  await (await openRecentConversations(page)).getByRole("link", { name: "管理全部会话", exact: true }).click();
  await page.getByLabel("搜索标题和消息正文").fill("月光");
  await filter(page);
  const row = page.getByRole("article", { name: "旅行记录", exact: true });
  await expect(row).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await row.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(row.getByText("已置顶", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "编辑标签" }).click();
  await row.getByLabel("标签（逗号分隔）").fill("Work, ＷＯＲＫ, 旅行");
  await row.getByRole("button", { name: "保存标签" }).click();
  await expect(row.getByText("work", { exact: true })).toBeVisible();
  await page.getByLabel("标签筛选").fill("WORK");
  await filter(page);
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await expect(page.getByText("没有符合条件的会话。")).toBeVisible();
  expect((await browserData(page, `/api/conversations/${id}`)).archived).toBe(true);
  await chooseOption(page.getByLabel("会话状态"), "已归档");
  await expect(row).toBeVisible();
  await chooseOption(page.getByLabel("会话状态"), "未归档");
  await expect(page.getByText("没有符合条件的会话。")).toBeVisible();
  // An old saved selection must not inject an archived chat back into the sidebar.
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), id);
  await page.getByRole("navigation", { name: "工作区导航" }).getByRole("link", { name: "聊天", exact: true }).click();
  await expect(page.getByText("其他会话", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("旅行记录", { exact: true })).toHaveCount(0);
  await app.restart();
  await manage(page, app.origin);
  await chooseOption(page.getByLabel("会话状态"), "已归档");
  await expect(row).toBeVisible();
  await expect(row.getByText("work", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "恢复并打开" }).click();
  await expect(page).toHaveURL(`${app.origin}/chat`);
  await expect(page.getByText("早期月光旅行路线", { exact: true })).toBeVisible();
  expect((await browserData(page, `/api/conversations/${id}`)).archived).toBe(false);
  expect(app.providerCalls).toHaveLength(0);
});

async function controlChanges(page: Page) {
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
  return () => page.evaluate(() => Reflect.get(window, "notices").dispatchEvent(new MessageEvent("changed", { data: "{}" })));
}

for (const elsewhere of [false, true]) test(`archiving the remembered conversation keeps it in All when the sidebar returns last (external=${elsewhere})`, async ({ page, app }) => {
  await register(page, app.origin);
  const id = await create(page, "刚打开的会话");
  if (elsewhere) await create(page, "另一个会话");
  await controlChanges(page);
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(chatTitle(page)).toHaveText("刚打开的会话");
  const sidebar = await openRecentConversations(page);
  await sidebar.getByRole("link", { name: "管理全部会话" }).click();
  const row = page.getByRole("article", { name: "刚打开的会话" });
  await expect(row).toBeVisible();
  await chooseOption(page.getByLabel("会话状态"), "全部");
  await expect(row.getByRole("button", { name: /更多操作/ })).toBeEnabled();
  if (elsewhere) {
    expect((await browserApi(page, `/api/conversations/${id}`, "PATCH", { archived: true })).status).toBe(200);
  }
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => { await gate; await route.continue(); });
  const restore = row.getByRole("button", { name: "恢复并打开" });
  try {
    if (elsewhere) {
      await page.getByRole("article", { name: "另一个会话" }).getByRole("button", { name: "置顶", exact: true }).click();
    } else {
      await row.getByRole("button", { name: /更多操作/ }).click();
      await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    }
    await expect(restore).toBeVisible();
  } finally { release(); }
  await expect(page.getByLabel("搜索标题和消息正文")).toBeEnabled();
  await expect(sidebar.locator(".sidebar-chat-open").filter({ hasText: "刚打开的会话" })).toHaveCount(0);
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(chatTitle(page)).toHaveText("刚打开的会话");
});

test("a late restore cannot replace the conversation opened from the sidebar", async ({ page, app }) => {
  await register(page, app.origin);
  await controlChanges(page);
  const old = await create(page, "待恢复的会话");
  await browserApi(page, `/api/conversations/${old}`, "PATCH", { archived: true });
  const next = await create(page, "选择的会话");
  await manage(page, app.origin);
  const sidebar = await openRecentConversations(page);
  await chooseOption(page.getByLabel("会话状态"), "已归档");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const path = `/api/conversations/${old}`;
  await page.route(`**${path}`, async route => {
    if (route.request().method() === "PATCH") await gate;
    await route.continue();
  });
  const restored = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === "PATCH");
  try {
    await page.getByRole("button", { name: "恢复并打开" }).click();
    await expect(page.getByLabel("搜索标题和消息正文")).toBeDisabled();
    await sidebar.getByRole("button", { name: "选择的会话", exact: true }).click();
    await expect(chatTitle(page)).toHaveText("选择的会话");
  } finally { release(); }
  expect((await restored).ok()).toBe(true);
  await expect(sidebar.getByRole("button", { name: "待恢复的会话", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("chat:last-active-id"))).toBe(next);
  await page.reload();
  await expect(chatTitle(page)).toHaveText("选择的会话");
});

test("opening a management result refreshes a stale sidebar summary without live notifications", async ({ page, app }) => {
  await register(page, app.origin);
  const id = await create(page, "之前的标题");
  await controlChanges(page);
  await manage(page, app.origin);
  await expect(page.locator(".sidebar-chat-open").filter({ hasText: "之前的标题" }).first()).toBeAttached();
  expect((await browserApi(page, `/api/conversations/${id}`, "PATCH", { title: "新会话标题" })).status).toBe(200);
  await page.getByLabel("搜索标题和消息正文").fill("新会话标题");
  const result = page.getByRole("article", { name: "新会话标题" });
  await result.getByRole("button", { name: "打开会话" }).click();
  await expect(chatTitle(page)).toHaveText("新会话标题");
});

test("a slow sidebar on focus leaves the new page and its selection intact", async ({ page, app }) => {
  await register(page, app.origin);
  for (let i = 0; i < 30; i++) await create(page, `重新显示 ${i}`);
  await controlChanges(page);
  await manage(page, app.origin);
  const rows = page.getByRole("article");
  await expect(rows).toHaveCount(30);
  await expect(page.locator(".sidebar-chat-open").first()).toBeAttached();
  await create(page, "回到前台");
  let releaseSidebar!: () => void, releaseList!: () => void;
  const sidebar = new Promise<void>(resolve => { releaseSidebar = resolve; });
  const list = new Promise<void>(resolve => { releaseList = resolve; });
  await page.route("**/api/conversations", async route => { await sidebar; await route.continue(); });
  await page.route("**/api/conversations?*", async route => { await list; await route.continue(); });
  const selected = rows.nth(30).getByRole("checkbox");
  try {
    await rows.first().getByRole("button", { name: /更多操作/ }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("menuitem", { name: "归档", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    releaseList();
    await expect(page.getByRole("article", { name: "回到前台" })).toBeVisible();
    await page.getByRole("button", { name: "加载更多会话" }).click();
    await selected.check();
  } finally { releaseList(); releaseSidebar(); }
  await expect(page.locator(".sidebar-chat-open").filter({ hasText: "回到前台" }).first()).toBeAttached();
  await page.getByRole("button", { name: "删除所选" }).click();
  await expect(page.getByRole("dialog").getByRole("listitem")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(selected).toBeChecked();
});

test("a second return refreshes both the filtered list and sidebar despite delayed snapshots", async ({ page, app }) => {
  await register(page, app.origin);
  const id = await create(page, "回焦旧标题");
  await controlChanges(page);
  await manage(page, app.origin);
  const list = (url: URL) => url.pathname === "/api/conversations" && url.searchParams.get("q") === "回焦";
  await expect(page.getByRole("article", { name: "回焦旧标题" })).toBeVisible();
  const sidebar = page.locator(".sidebar-chat-open");
  await expect(sidebar.filter({ hasText: "回焦旧标题" }).first()).toBeAttached();
  const filtered = page.waitForResponse(response => list(new URL(response.url())));
  await page.getByLabel("搜索标题和消息正文").fill("回焦");
  await filtered;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const captured = [];
  for (const url of [list, "**/api/conversations"]) {
    let capture!: () => void;
    captured.push(new Promise<void>(resolve => { capture = resolve; }));
    await page.route(url, async route => {
      const response = await route.fetch();
      capture();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
  }
  const focus = () => page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  const updated = page.getByRole("article", { name: "回焦新标题" });
  try {
    await focus();
    await Promise.all(captured);
    await browserApi(page, `/api/conversations/${id}`, "PATCH", { title: "回焦新标题" });
    await focus();
    await expect(updated).toBeVisible();
    const old = page.waitForResponse(response => list(new URL(response.url())));
    release();
    await old;
  } finally { release(); }
  await expect(sidebar.filter({ hasText: "回焦新标题" }).first()).toBeAttached();
  await expect(updated).toBeVisible();
});

test("a deferred sidebar refresh preserves a rejected tag edit and its error until retry", async ({ page, app }) => {
  await register(page, app.origin);
  const id = await create(page, "标签编辑");
  const changed = await controlChanges(page);
  await manage(page, app.origin);
  const row = page.getByRole("article", { name: "标签编辑" });
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "编辑标签" }).click();
  const input = row.getByLabel("标签（逗号分隔）");
  await input.fill("旅行");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/conversations/${id}`, async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { message: "这个标签没有保存" } } });
  }, { times: 1 });
  const save = row.getByRole("button", { name: "保存标签" });
  try {
    await save.click();
    await expect(input).toBeDisabled();
    await create(page, "其他窗口新建");
    await changed();
    await expect(page.locator(".sidebar-chat-open").filter({ hasText: "其他窗口新建" }).first()).toBeAttached();
  } finally { release(); }
  await expect(page.getByRole("article", { name: "其他窗口新建" })).toBeVisible();
  await expect(input).toHaveValue("旅行");
  const alert = page.locator("main").getByRole("alert");
  await expect(alert).toContainText("这个标签没有保存");
  await save.click();
  await expect(row.getByText("旅行", { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
});

test("a change already read after pinning cannot discard the next page, but a newer change still refreshes", async ({ page, app }) => {
  await page.clock.install();
  await register(page, app.origin);
  for (let i = 0; i < 31; i++) await create(page, `分页记录 ${i}`);
  // Deliver the change before its PATCH response and hold the slower sidebar.
  const changed = await controlChanges(page);
  await manage(page, app.origin);
  const rows = page.getByRole("article");
  await expect(rows).toHaveCount(30);
  await expect(page.locator(".sidebar-chat-open").first()).toBeAttached();
  await page.clock.pauseAt(Date.now() + 1000);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sidebar = (url: URL) => url.pathname === "/api/conversations" && !url.search;
  await page.route(sidebar, async route => { await gate; await route.continue(); });
  await page.route("**/api/conversations/*", async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    await changed();
    await route.fulfill({ response });
  });
  const reads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/conversations" && request.method() === "GET") {
      reads.push(sidebar(url) ? "sidebar" : url.searchParams.has("cursor") ? "more" : "first");
    }
  });
  const more = page.getByRole("button", { name: "加载更多会话" });
  try {
    const pending = page.waitForRequest(request => sidebar(new URL(request.url())));
    await rows.first().getByRole("button", { name: "置顶", exact: true }).click();
    await pending;
    await page.clock.runFor(200);
  } finally { release(); }
  await more.click();
  await expect(rows).toHaveCount(31);
  await page.clock.runFor(200);
  expect(reads.filter(read => read === "sidebar")).toHaveLength(1);
  expect(reads.filter(read => read !== "sidebar")).toEqual(["first", "more"]);
  // In the opposite order, a later sidebar read must outlive the manager's
  // slow response. The new conversation is absent from that older snapshot.
  let releaseList!: () => void;
  const slowList = new Promise<void>(resolve => { releaseList = resolve; });
  let captured!: () => void;
  const snapshot = new Promise<void>(resolve => { captured = resolve; });
  await page.route("**/api/conversations?*", async route => {
    const response = await route.fetch();
    captured();
    await slowList;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await rows.first().getByRole("button", { name: "取消置顶", exact: true }).click();
    await snapshot;
    await create(page, "来自其他窗口");
    await changed();
    await page.clock.runFor(200);
    await expect(page.locator(".sidebar-chat-open").filter({ hasText: "来自其他窗口" }).first()).toBeAttached();
  } finally { releaseList(); }
  await expect(page.getByRole("article", { name: "来自其他窗口" })).toBeVisible();
  await expect(rows).toHaveCount(30);
  await expect(more).toBeEnabled();
});

test("conversation pagination and bulk deletion require visible selection and explicit confirmation", { tag: "@integration" }, async ({ page, app }) => {
  await register(page, app.origin);
  for (let i = 0; i < 33; i++) await create(page, `批量会话 ${i}`);
  await manage(page, app.origin);
  await expect(page.getByRole("article")).toHaveCount(30);
  const search = page.getByLabel("搜索标题和消息正文");
  const more = page.getByRole("button", { name: "加载更多会话" });
  const first = page.getByRole("article").first().getByRole("checkbox");
  await first.check();
  await search.focus();
  await search.dispatchEvent("compositionstart");
  await search.fill("批量");
  await expect(more).toBeDisabled();
  await expect(page.getByRole("button", { name: "删除所选" })).toBeDisabled();
  await search.clear();
  await search.dispatchEvent("compositionend");
  await expect(first).toBeChecked();
  await first.uncheck();
  await page.getByRole("button", { name: "加载更多会话" }).click();
  await expect(page.getByRole("article")).toHaveCount(33);
  await page.getByRole("checkbox", { name: "选择 批量会话 0", exact: true }).check();
  await page.getByRole("checkbox", { name: "选择 批量会话 1", exact: true }).check();
  await page.getByRole("button", { name: "删除所选" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("批量会话 0");
  await expect(confirm).toContainText("批量会话 1");
  await expect(confirm.getByRole("button", { name: "取消删除" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).not.toBeVisible();
  expect(app.readRows("SELECT id FROM chats")).toHaveLength(33);
  // A refresh replaces the loaded pages. The open confirmation must not
  // silently become permission to delete only the remaining first-page row.
  await page.getByRole("button", { name: "清除选择" }).click();
  const rows = page.getByRole("article");
  await rows.first().getByRole("checkbox").check();
  await rows.nth(30).getByRole("checkbox").check();
  await page.getByRole("button", { name: "删除所选" }).click();
  await expect(confirm.getByRole("listitem")).toHaveCount(2);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("main article")).toHaveCount(30);
  await expect(confirm).not.toBeVisible();
  await expect(rows.first().getByRole("checkbox")).toBeChecked();
  expect(app.readRows("SELECT id FROM chats")).toHaveLength(33);
  await chooseOption(page.getByLabel("会话状态"), "全部");
  await filter(page);
  // Bulk actions appear only once something is selected.
  await expect(page.getByRole("button", { name: "删除所选" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "选择前 50 个已加载会话" }).check();
  await page.getByRole("button", { name: "删除所选" }).click();
  await confirm.getByRole("button", { name: "确认永久删除" }).click();
  await expect(page.getByText("已删除 30 个会话。")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(3);
  expect(app.readRows("SELECT id FROM chats")).toHaveLength(3);
  // Deleted conversations leave the selection, so another delete right after only sends what is listed.
  await expect(page.getByRole("button", { name: "删除所选" })).toHaveCount(0);
  await page.getByRole("article").first().getByRole("checkbox").check();
  await page.getByRole("article").nth(1).getByRole("checkbox").check();
  await expect(page.getByText(/已选 2 \/ 50/)).toBeVisible();
  await page.getByRole("button", { name: "删除所选" }).click();
  await confirm.getByRole("button", { name: "确认永久删除" }).click();
  await expect(page.getByText("已删除 2 个会话。")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  expect(app.readRows("SELECT id FROM chats")).toHaveLength(1);
  expect(app.providerCalls).toHaveLength(0);
});

test("browser exports download complete text snapshots and keep media private", { tag: "@integration" }, async ({ page, browser, app }, info) => {
  await register(page, app.origin);
  const id = await create(page, "导出会话");
  const asset = await page.evaluate(async () => {
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII="), c => c.charCodeAt(0));
    const form = new FormData(); form.append("files", new Blob([bytes], { type: "image/png" }), "test.png");
    return (await (await fetch("/api/media/upload", { method: "POST", body: form })).json()).data[0];
  });
  expect((await browserApi(page, `/api/conversations/${id}/messages`, "POST", { role: "user", content: "__USER_MESSAGE__:" + JSON.stringify({ type: "user-message", text: "导出正文\n```\n<script>literal</script>", files: [{ url: asset.url, mediaType: asset.mediaType }] }) })).status).toBe(201);
  await manage(page, app.origin);
  for (const [format, suffix] of [["JSON", "json"], ["Markdown", "md"]]) {
    const pending = page.waitForEvent("download");
    await page.getByRole("article").getByRole("button", { name: /更多操作/ }).click();
    await page.getByRole("menuitem", { name: `导出 ${format}`, exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(new RegExp(`^conversation-[a-f0-9]{12}\\.${suffix}$`));
    const file = info.outputPath(download.suggestedFilename());
    await download.saveAs(file);
    const contents = await readFile(file, "utf8");
    expect(contents).toContain("导出正文"); expect(contents).toContain(asset.assetId);
    expect(contents).not.toContain("data:image"); expect(contents).not.toContain("relativePath");
    if (suffix === "json") {
      const snapshot = JSON.parse(contents);
      expect(snapshot.messages).toHaveLength(1);
      expect(snapshot.messages[0].attachments[0].url).toBe(asset.url);
    } else expect(contents).toContain("````text");
  }
  const anonymous = await browser.newContext({ storageState: NO_CREDENTIAL_STATE });
  try {
    // The local access credential is the only remaining boundary: a context
    // that never obtained one can read nothing and change nothing.
    const base = localHostOrigin(app.origin);
    expect((await anonymous.request.get(`${base}/api/conversations/${id}/export`)).status()).toBe(401);
    expect((await anonymous.request.post(`${base}/api/conversations/bulk-delete`, { data: { ids: [id], confirm: true } })).status()).toBe(401);
    expect((await anonymous.request.get(`${base}${asset.url}`)).status()).toBe(401);
    expect(JSON.stringify(await (await anonymous.request.get(`${base}/api/conversations`)).json())).toContain("UNAUTHORIZED");
  } finally { await anonymous.close(); }
  // The workspace that did obtain one still holds its own data untouched.
  expect((await browserData(page, "/api/conversations")).map((chat: { id: string }) => chat.id)).toContain(id);
  expect(app.providerCalls).toHaveLength(0);
});

test("conversation validation, rate limits and credential refusal surface actionable errors", { tag: "@integration" }, async ({ page, browser, app }) => {
  await register(page, app.origin);
  const id = await create(page, "边界验证");
  await manage(page, app.origin);
  await page.getByLabel("搜索标题和消息正文").fill("x"); await filter(page);
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "重置", exact: true }).click();
  const row = page.getByRole("article");
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "编辑标签" }).click();
  await row.getByLabel("标签（逗号分隔）").fill("x".repeat(33));
  await row.getByRole("button", { name: "保存标签" }).click();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(row.getByLabel("标签（逗号分隔）")).toHaveValue("x".repeat(33));
  for (let i = 0; i < 6; i++) expect((await browserApi(page, `/api/conversations/${id}/export?format=json`)).status).toBe(200);
  await row.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "导出 JSON", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(/rate|频繁|稍后|limit/i);
  const cookies = (await page.context().cookies()).map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  const denied = await fetch(`${localHostOrigin(app.origin)}/api/conversations/bulk-delete`, { method: "POST", headers: { cookie: cookies, origin: "https://outside.invalid", "content-type": "application/json" }, body: JSON.stringify({ ids: [id], confirm: true }) });
  expect(denied.status).toBe(403);
  // A request that presents no credential is refused before anything is read.
  const anonymous = await browser.newContext({ storageState: NO_CREDENTIAL_STATE });
  try {
    const base = localHostOrigin(app.origin);
    expect((await anonymous.request.post(`${base}/api/conversations/bulk-delete`, { data: { ids: [id], confirm: true }, headers: { origin: base } })).status()).toBe(401);
  } finally { await anonymous.close(); }
  expect(app.readRows("SELECT id FROM chats")).toHaveLength(1);
  // The workspace itself stays usable; there is no login page to fall back to.
  await page.reload(); await expect(page).not.toHaveURL(/\/login$/);
  expect(app.providerCalls).toHaveLength(0);
});

test("a message sent while a new conversation is still being created goes into it, and only one is created", async ({ page, app }) => {
  await register(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(`${app.origin}/chat`);
  const composer = page.getByPlaceholder(/输入你的问题/);
  await expect(composer).toBeEnabled();
  // Creating reads the saved defaults first; held back, as on a slow machine, the message is
  // sent before the conversation exists. It used to create a second one and be dropped.
  await page.route(url => url.pathname === "/api/models", async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
  const newChat = page.getByRole("button", { name: "新会话", exact: true });
  await newChat.click();
  await composer.fill("新会话里的第一句话");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("离线回答：新会话里的第一句话", { exact: true })).toBeVisible();
  // The button stays disabled while it creates; once it is back, creating has finished,
  // and the page must still show the answer rather than a second, empty conversation.
  await expect(newChat).toBeEnabled();
  await expect(page.getByText("离线回答：新会话里的第一句话", { exact: true })).toBeVisible();
  const chats = await browserData(page, "/api/conversations");
  expect(chats).toHaveLength(1);
  expect(chats[0].title).toBe("新会话里的第一句话");
});

test("interrupted tool history allows follow-ups after page changes and a server restart", { tag: "@integration" }, async ({ page, app }) => {
  await register(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await create(page, "中断后的会话");
  const { DatabaseSync } = await import("node:sqlite");
  const file = (app.readRows("PRAGMA database_list") as { file: string }[])[0].file;
  const writer = new DatabaseSync(file);
  const interrupted = "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
    type: "assistant-tool-message", text: "已完成第一步。", tools: [
      { toolName: "readProjectFile", toolCallId: "call|1:read.0", state: "input-available", input: {} },
      { toolName: "retiredTool", toolCallId: "call-2", state: "output-error", errorText: "Unknown tool" },
    ],
  });
  try {
    writer.exec("PRAGMA busy_timeout=5000");
    const insert = writer.prepare("INSERT INTO messages (id, chatId, role, content, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)");
    const now = Date.now();
    insert.run("earlier", id, "user", "查看进度", "success", now - 2);
    insert.run("interrupted", id, "assistant", interrupted, "error", now - 1);
  } finally { writer.close(); }
  const url = `${app.origin}/chat?conversationId=${id}`;
  const transcript = page.getByTestId("message-list");
  const send = page.getByRole("button", { name: "发送", exact: true });
  const ask = async (text: string) => {
    await page.getByPlaceholder(/输入你的问题/).fill(text);
    const posted = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/chat");
    await send.click();
    const messageId = (await posted).postDataJSON().messages.at(-1).id;
    await expect(transcript.getByText(`离线回答：${text}`, { exact: true })).toBeVisible();
    await expect(send).toBeVisible();
    expect(app.readRows("SELECT role FROM messages WHERE chatId = ? AND clientMessageId = ?", id, messageId)).toEqual([{ role: "user" }]);
  };
  await page.goto(url);
  await expect(transcript).toContainText("已完成第一步。");
  await ask("继续确认");
  await manage(page, app.origin);
  await page.goto(url);
  await expect(transcript.getByText("继续确认", { exact: true })).toHaveCount(1);
  await ask("切页后确认");
  await page.goto("about:blank");
  await app.restart();
  await page.goto(url);
  await expect(transcript.getByText("切页后确认", { exact: true })).toHaveCount(1);
  await ask("重启后确认");
  expect(app.readRows("SELECT content FROM messages WHERE id = ?", "interrupted")).toEqual([{ content: interrupted }]);
  expect(app.readRows("SELECT id FROM agent_steps WHERE toolName IN ('readProjectFile', 'retiredTool')")).toEqual([]);
});

test("a conversation is named after its first request, not its greeting; the top bar and the list agree, a reload keeps it, a name given meanwhile wins, and a failure keeps the first message", async ({ page, app }) => {
  await register(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(`${app.origin}/chat`);
  const composer = page.getByPlaceholder(/输入你的问题/);
  const send = async (text: string) => {
    await composer.fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByTestId("message-list").locator('[data-message-role="assistant"]').last()).toContainText(`离线回答：${text}`);
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  };
  const topTitle = page.locator(".workspace-topbar .chat-title-text");
  const newest = async () => ((await browserData(page, "/api/conversations")) as { id: string; title: string }[])[0];
  // A new conversation is open once its button is back and the top bar no longer names the last one.
  const startNew = async (previous: string) => {
    await page.getByRole("button", { name: "新会话", exact: true }).click();
    await expect(page.getByRole("button", { name: "新会话", exact: true })).toBeEnabled();
    await expect(topTitle).not.toHaveText(previous);
  };

  // A greeting stays the title: it says nothing to name.
  await send("你好");
  await expect(topTitle).toHaveText("你好");
  await page.waitForTimeout(800);
  expect((await newest()).title).toBe("你好");
  // The request names it, and the answer was not held up for it.
  await send("OFFLINE_TITLE 整理第三季度销售数据");
  await expect(topTitle).toHaveText("离线标题·整理第三季度销售");
  const sidebar = await openRecentConversations(page);
  await expect(sidebar.getByRole("button", { name: /^离线标题·整理第三季度销售/ })).toBeVisible();
  await page.reload();
  await expect(topTitle).toHaveText("离线标题·整理第三季度销售");

  // Renamed while its title is still being written: the user's name stays.
  await startNew("离线标题·整理第三季度销售");
  await send("OFFLINE_TITLE_SLOW 写一份周报");
  const slow = await newest();
  expect((await browserApi(page, `/api/conversations/${slow.id}`, "PATCH", { title: "我的周报" })).status).toBe(200);
  await page.waitForTimeout(3_500);
  expect((await browserData(page, `/api/conversations/${slow.id}`) as { title: string }).title).toBe("我的周报");
  await expect(topTitle).toHaveText("我的周报");

  // A title that cannot be written: the first message stays, readable.
  await startNew("我的周报");
  await send("OFFLINE_TITLE_FAIL 帮我整理会议纪要");
  await page.waitForTimeout(800);
  expect((await newest()).title).toBe("OFFLINE_TITLE_FAIL 帮我整理会议纪要");
  await expect(topTitle).toHaveText("OFFLINE_TITLE_FAIL 帮我整理会议纪要");
});
