import { expect, test, type Page } from "@playwright/test";
import { chatTitle } from "../helpers/chat-header";
import { DEFAULT_MODEL } from "../../src/config/model";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { openRecentConversations } from "../helpers/conversations";

// The conversations in the sidebar, against a mocked service: their sections,
// what their dots say, and what their menu changes, on the chat page and off it.

type Summary = { id: string; title: string; lastMessageAt: string; messageCount: number; workspaceGrantId?: string; pinned?: boolean; archived?: boolean; awaitingApproval?: boolean; answering?: boolean; unread?: boolean; task?: { id: string; model: null; running: boolean } | null };
const now = new Date().toISOString();
const summary = (id: string, title: string, extra: Partial<Summary> = {}): Summary => ({ id, title, lastMessageAt: now, messageCount: 1, ...extra });

async function panels(page: Page) {
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(DEFAULT_MODEL, ["chat"])], { chat: DEFAULT_MODEL }) }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: { data: [] } }));
}

/** A service holding `chats`, which PATCH changes and the list reads back. */
async function service(page: Page, chats: Summary[]) {
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats.filter(chat => !chat.archived), pageInfo: { nextCursor: null, hasMore: false } } }));
  await page.route(/\/api\/conversations\/[^/?]+$/, async route => {
    const id = new URL(route.request().url()).pathname.split("/").pop()!;
    const chat = chats.find(item => item.id === id);
    if (!chat) return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      patches.push({ id, body });
      const { readThrough, ...changes } = body;
      if (!readThrough || (readThrough.lastMessageAt === chat.lastMessageAt && readThrough.messageCount === chat.messageCount)) {
        Object.assign(chat, changes);
      }
    }
    await route.fulfill({ json: { data: chat } });
  });
  await page.route("**/api/conversations/*/messages", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    const chat = chats.find(item => item.id === id);
    if (!chat) return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
    const { lastMessageAt, messageCount } = chat;
    return route.fulfill({ json: { readThrough: { lastMessageAt, messageCount }, data: [{
      id: "row-" + id, clientMessageId: "reply-" + id, role: "assistant", content: "Reply in " + id, createdAt: lastMessageAt,
    }] } });
  });
  return patches;
}

test("conversations sort into pinned, scheduled tasks and the rest, and say which need attention", async ({ page }) => {
  await panels(page);
  const unseen = summary("unseen", "没看过的回答", { unread: true, lastMessageAt: new Date(Date.now() - 3 * 60_000).toISOString() });
  const patches = await service(page, [
    summary("pinned", "置顶的会话", { pinned: true }),
    summary("brief", "每日简报", { task: { id: "t1", model: null, running: true } }),
    summary("weekly", "周报", { task: { id: "t2", model: null, running: false }, lastMessageAt: new Date(Date.now() - 86_400_000).toISOString() }),
    summary("waiting", "等着批准的会话", { awaitingApproval: true }),
    summary("plain", "普通会话"),
    summary("elsewhere", "别处在回答", { answering: true, lastMessageAt: new Date(Date.now() - 2 * 60_000).toISOString() }),
    unseen,
    // Last in what the service returns (a conversation kept from beyond its first page), yet the latest.
    summary("latest", "刚刚回答的会话", { lastMessageAt: new Date(Date.now() + 60_000).toISOString() }),
  ]);
  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  const section = (name: string) => sidebar.getByRole("region", { name, exact: true });
  await expect(section("置顶").locator(".sidebar-chat-open")).toHaveText(["置顶的会话"]);
  await expect(section("定时任务").locator(".sidebar-chat-open")).toHaveText([/^每日简报/, /^周报/]);
  // The rest in one list, most recently active first.
  await expect(section("会话").locator(".sidebar-chat-open")).toHaveText([/^刚刚回答的会话/, /^等着批准的会话/, /^普通会话/, /^别处在回答/, /^没看过的回答/]);
  // The group supplies the visual context while the row keeps its accessible description.
  await expect(section("定时任务").getByRole("img")).toHaveCount(0);
  await expect(section("定时任务").getByRole("button", { name: /^每日简报/ })).toHaveAccessibleName(/定时任务的会话/);
  // New conversations start from the + beside the list's name.
  await expect(sidebar.getByRole("button", { name: "新会话", exact: true })).toBeVisible();

  // The dot, and the words a screen reader hears for it.
  const row = (title: string) => sidebar.getByRole("button", { name: new RegExp(`^${title}`) });
  await expect(row("每日简报")).toHaveAccessibleName(/任务运行中/);
  await expect(row("每日简报").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "task");
  await expect(row("等着批准的会话")).toHaveAccessibleName(/等你批准/);
  await expect(row("等着批准的会话").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "approval");
  await expect(row("周报").locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", /.+/);
  // Answering in another window or by the service, and an answer not opened yet.
  await expect(row("别处在回答")).toHaveAccessibleName(/正在回答/);
  await expect(row("别处在回答").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "working");
  await expect(row("没看过的回答")).toHaveAccessibleName(/有新回答/);
  await expect(row("没看过的回答").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "unread");
  // Opened, it is read: the dot goes, and the service is told.
  await row("没看过的回答").click();
  await expect(chatTitle(page)).toHaveText("没看过的回答");
  await expect(page.getByText("Reply in unseen", { exact: true })).toBeVisible();
  await expect(row("没看过的回答").locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", /.+/);
  await expect.poll(() => patches.filter(patch => patch.id === unseen.id)).toEqual([{
    id: unseen.id, body: { unread: false, readThrough: { lastMessageAt: unseen.lastMessageAt, messageCount: unseen.messageCount } },
  }]);
  await expect(row("普通会话").locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", /.+/);

  // A section folds away, and stays folded the next time the app opens.
  const pinnedHeader = sidebar.getByRole("button", { name: "置顶", exact: true });
  await pinnedHeader.click();
  await expect(pinnedHeader).toHaveAttribute("aria-expanded", "false");
  await expect(pinnedHeader.locator("svg")).toHaveCount(0);
  await pinnedHeader.click();
  await expect(pinnedHeader).toHaveAttribute("aria-expanded", "true");
  const header = sidebar.getByRole("button", { name: "定时任务", exact: true });
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(header.locator("svg")).toHaveCount(0);
  await expect(row("每日简报")).toHaveCount(0);
  // It eases shut rather than vanishing, and nothing in it can be reached while shut.
  const fold = section("定时任务").locator(".sidebar-chat-fold");
  await expect.poll(() => fold.evaluate(node => node.getBoundingClientRect().height)).toBe(0);
  await expect(fold).toHaveAttribute("inert", "");
  await page.reload();
  const reopened = await openRecentConversations(page);
  await expect(reopened.getByRole("button", { name: "定时任务", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(reopened.getByRole("button", { name: /^每日简报/ })).toHaveCount(0);
  await reopened.getByRole("button", { name: "定时任务", exact: true }).click();
  await expect(reopened.getByRole("button", { name: /^每日简报/ })).toBeVisible();
});

test("a conversation opens from any page, and its menu pins and archives it", async ({ page }) => {
  await panels(page);
  const patches = await service(page, [summary("alpha", "Alpha"), summary("beta", "Beta")]);
  await page.goto("/tasks");
  const sidebar = await openRecentConversations(page);
  const row = (title: string) => sidebar.getByRole("button", { name: new RegExp(`^${title}`) });
  await row("Beta").click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(chatTitle(page)).toHaveText("Beta");
  await expect(row("Beta")).toHaveAttribute("aria-current", "true");

  // Pinned, it moves up into its own section.
  await sidebar.getByRole("button", { name: "会话操作：Beta", exact: true }).click();
  await page.getByRole("menuitem", { name: "置顶", exact: true }).click();
  await expect(sidebar.getByRole("region", { name: "置顶", exact: true }).getByRole("button", { name: /^Beta/ })).toBeVisible();
  expect(patches).toEqual([{ id: "beta", body: { pinned: true } }]);

  // Archiving the open conversation takes it out of the list and opens the next one.
  await sidebar.getByRole("button", { name: "会话操作：Beta", exact: true }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await expect(row("Beta")).toHaveCount(0);
  await expect(page.getByText("已归档", { exact: true })).toBeVisible();
  await expect(chatTitle(page)).toHaveText("Alpha");
  await expect(row("Alpha")).toHaveAttribute("aria-current", "true");
  expect(patches.at(-1)).toEqual({ id: "beta", body: { archived: true } });
});

test("project headers only fold while opening a loaded conversation keeps the sidebar pages", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await panels(page);
  const projectChat = summary("inside", "项目会话", { workspaceGrantId: "project" });
  const other = summary("outside", "普通会话");
  await service(page, [other, projectChat]);
  let firstPages = 0, projectPages = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/conversations(?:\?.*)?$/, async route => {
    const { searchParams } = new URL(route.request().url());
    if (searchParams.get("group") === "project") {
      projectPages++;
      await held;
      return route.fulfill({ json: { data: [projectChat], pageInfo: { nextCursor: null } } });
    }
    if (!searchParams.has("cursor")) firstPages++;
    return route.fulfill({ json: { data: [other], pageInfo: { nextCursor: null }, workspaces: [
      { id: "project", label: "样例项目", realPath: "D:/Project", hasActiveConversations: true },
    ] } });
  });
  try {
    await page.goto("/chat");
    const sidebar = await openRecentConversations(page);
    await expect(chatTitle(page)).toHaveText("普通会话");
    const resize = page.getByRole("separator", { name: "调整侧边栏宽度" });
    await expect(resize).not.toHaveAttribute("title", /.+/);
    await expect(resize).not.toHaveAttribute("data-tip-title", /.+/);
    const project = sidebar.getByRole("button", { name: "样例项目", exact: true });
    const header = sidebar.locator(".sidebar-project-header");
    const create = sidebar.getByRole("button", { name: "在 样例项目 中新建会话", exact: true });
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await expect(project.locator(".sidebar-project-chevron")).toBeVisible();
    await expect(header).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const ordinary = sidebar.getByRole("region", { name: "会话", exact: true });
    const start = await ordinary.boundingBox();
    await project.hover();
    await expect(header).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(create).toHaveCSS("opacity", "1");
    await project.click();
    await expect.poll(() => projectPages).toBe(1);
    const loading = sidebar.getByRole("region", { name: "样例项目", exact: true }).getByRole("status");
    await expect(loading).toHaveText("正在加载项目会话…");
    await page.getByRole("link", { name: "首页", exact: true }).hover();
    await expect(project).toBeFocused();
    await expect(header).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(create).toHaveCSS("opacity", "0");
    expect(await ordinary.boundingBox()).toEqual(start);
    release();
    const countBefore = firstPages;
    const row = sidebar.getByRole("button", { name: "项目会话", exact: true });
    await row.click();
    await expect(loading).toBeEmpty();
    await expect(chatTitle(page)).toHaveText("项目会话");
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(project).not.toHaveAttribute("aria-current", /.+/);
    await expect(header).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(firstPages).toBe(countBefore);
    expect(projectPages).toBe(1);
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await expect(chatTitle(page)).toHaveText("项目会话");
  } finally { release(); }
});

test("a preference write releases stale sidebar paging even without a change event", async ({ page }) => {
  await panels(page);
  const current = summary("current", "当前会话");
  await service(page, [current]);
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [current], pageInfo: { nextCursor: "older" } } }));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  await page.route("**/api/conversations?cursor=older", async route => {
    const first = ++reads === 1;
    if (first) await held;
    await route.fulfill({ json: { data: [first ? summary("stale", "过期会话") : summary("older", "更早的会话")], pageInfo: { nextCursor: null } } });
  });
  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  const scroller = sidebar.locator(".sidebar-chats-scroll");
  try {
    await expect(chatTitle(page)).toHaveText("当前会话");
    await scroller.press("End");
    await expect.poll(() => reads).toBe(1);
    await expect(scroller).toHaveAttribute("aria-busy", "true");
    const saved = page.waitForResponse(response => response.url().endsWith("/api/conversations/current") && response.request().method() === "PATCH");
    await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
    await page.getByRole("option", { name: "文生图模式", exact: true }).click();
    await saved;
    await expect(scroller).not.toHaveAttribute("aria-busy", "true");
    await scroller.press("End");
    await expect(sidebar.getByRole("button", { name: "更早的会话", exact: true })).toBeVisible();
    const late = page.waitForResponse("**/api/conversations?cursor=older");
    release();
    await (await late).finished();
    await expect(sidebar.getByRole("button", { name: "过期会话", exact: true })).toHaveCount(0);
    expect(reads).toBe(2);
  } finally { release(); }
});

test("a refreshed first page retires paging started while the old list was still visible", async ({ page }) => {
  await panels(page);
  const current = summary("current", "当前会话");
  await service(page, [current]);
  let releaseList!: () => void, releaseOld!: () => void;
  const pendingList = new Promise<void>(resolve => { releaseList = resolve; });
  const pendingOld = new Promise<void>(resolve => { releaseOld = resolve; });
  let refreshing = false;
  await page.route("**/api/conversations", async route => {
    if (refreshing) await pendingList;
    const data = refreshing ? [current, summary("new", "新会话列表")] : [current];
    await route.fulfill({ json: { data, pageInfo: { nextCursor: refreshing ? "new-page" : "old-page" } } });
  });
  await page.route("**/api/conversations?cursor=old-page", async route => {
    await pendingOld;
    await route.fulfill({ json: { data: [summary("stale", "过期会话")], pageInfo: { nextCursor: null } } });
  });
  await page.route("**/api/conversations?cursor=new-page", route =>
    route.fulfill({ json: { data: [summary("older", "更早的会话")], pageInfo: { nextCursor: null } } }));
  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  const scroller = sidebar.locator(".sidebar-chats-scroll");
  try {
    await expect(chatTitle(page)).toHaveText("当前会话");
    refreshing = true;
    const refresh = page.waitForRequest("**/api/conversations");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refresh;
    await scroller.press("End");
    await expect(scroller).toHaveAttribute("aria-busy", "true");
    releaseList();
    await expect(sidebar.getByRole("button", { name: "新会话列表", exact: true })).toBeVisible();
    await expect(scroller).not.toHaveAttribute("aria-busy", "true");
    const late = page.waitForResponse("**/api/conversations?cursor=old-page");
    releaseOld();
    await (await late).finished();
    await scroller.press("End");
    await expect(sidebar.getByRole("button", { name: "更早的会话", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: "过期会话", exact: true })).toHaveCount(0);
  } finally { releaseList(); releaseOld(); }
});

test("a short sidebar loads older conversations only on downward input and keeps existing rows steady", async ({ page }) => {
  await panels(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const current = summary("current", "当前会话");
  const older = summary("older", "更早的会话", { lastMessageAt: "2020-01-01T00:00:00.000Z" });
  await service(page, [current, older]);
  let olderRequests = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/conversations(?:\?.*)?$/, async route => {
    const { searchParams } = new URL(route.request().url());
    if (!searchParams.has("cursor")) {
      return route.fulfill({ json: { data: [current], pageInfo: { nextCursor: "older-page" } } });
    }
    olderRequests++;
    if (olderRequests === 1) return route.fulfill({ status: 500, json: { error: { message: "page unavailable" } } });
    await held;
    return route.fulfill({ json: { data: [older], pageInfo: { nextCursor: null } } });
  });

  try {
    await page.goto("/chat");
    const sidebar = await openRecentConversations(page);
    const scroller = sidebar.locator(".sidebar-chats-scroll");
    const progress = sidebar.locator(".sidebar-chats-viewport > .sidebar-chat-paging-progress");
    const row = sidebar.getByRole("button", { name: "当前会话", exact: true });
    await expect(chatTitle(page)).toHaveText("当前会话");
    await expect(sidebar.getByRole("button", { name: "加载更早会话", exact: true })).toHaveCount(0);
    await row.click();
    expect(await scroller.evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0);
    await scroller.press("Home");
    expect(olderRequests).toBe(0);

    const rowBefore = await row.boundingBox();
    const viewportBefore = await scroller.boundingBox();
    await scroller.press("End");
    await expect.poll(() => olderRequests).toBe(1);
    await expect(page.getByText("page unavailable", { exact: true })).toBeVisible();
    await expect(scroller).not.toHaveAttribute("aria-busy", "true");

    await scroller.press("End");
    await expect(scroller).toHaveAttribute("aria-busy", "true");
    await expect(progress).toHaveCSS("opacity", "1");
    await expect(progress.locator("svg")).toHaveCSS("animation-name", "none");
    expect(await row.boundingBox()).toEqual(rowBefore);
    expect(await scroller.boundingBox()).toEqual(viewportBefore);
    await scroller.press("End");
    expect(olderRequests).toBe(2);

    release();
    await expect(sidebar.getByRole("button", { name: "更早的会话", exact: true })).toBeVisible();
    await expect(progress).toHaveCSS("opacity", "0");
    expect(await row.boundingBox()).toEqual(rowBefore);
    await scroller.press("End");
    expect(olderRequests).toBe(2);
  } finally { release(); }
});

test("group lists stop at their edges while the sidebar gutter scrolls the full conversation area", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await panels(page);
  await service(page, Array.from({ length: 12 }, (_, index) => [
    summary(`pin-${index}`, `置顶记录 ${index}`, { pinned: true }),
    summary(`task-${index}`, `定时记录 ${index}`, { task: { id: `job-${index}`, model: null, running: false } }),
    summary(`chat-${index}`, `普通记录 ${index}`),
  ]).flat());
  await page.goto("/chat");

  const sidebar = await openRecentConversations(page);
  const outer = sidebar.locator(".sidebar-chats-scroll");
  const offset = () => outer.evaluate(element => element.scrollTop);
  const home = page.getByRole("link", { name: "首页", exact: true });
  const navPosition = await home.boundingBox();
  const newChat = sidebar.getByRole("button", { name: "新会话", exact: true });
  const pinnedHeading = sidebar.getByRole("button", { name: "置顶", exact: true });
  await expect(outer).toHaveCSS("scrollbar-width", "none");

  for (const name of ["置顶", "定时任务"]) {
    const list = sidebar.getByRole("region", { name, exact: true }).locator(".sidebar-chat-group-scroll");
    await expect(list).toHaveAttribute("data-edges", "bottom");
    await expect(list).toHaveCSS("scrollbar-width", "none");
    await list.hover();
    const before = await offset();
    await page.mouse.wheel(0, 2_000);
    await expect(list).toHaveAttribute("data-edges", "top");
    await page.mouse.wheel(0, 2_000);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await offset()).toBe(before);
    const frame = (await outer.boundingBox())!;
    await page.mouse.move(frame.x + frame.width - 5, frame.y + frame.height / 2);
    await page.mouse.wheel(0, -2_000);
    await expect.poll(offset).toBe(0);
  }

  const bounds = (await outer.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, 2_000);
  await expect.poll(offset).toBeGreaterThan(0);
  await expect(pinnedHeading).not.toBeInViewport();
  await expect(newChat).toBeInViewport();
  expect(await home.boundingBox()).toEqual(navPosition);
});

for (const count of [8, 9]) test(`a clipped group of ${count} conversations reaches its last row without scrolling the sidebar`, async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await panels(page);
  const chats = Array.from({ length: count }, (_, index) => summary(`chat-${index}`, `会话记录 ${index}`));
  const projectChats = Array.from({ length: 2 }, (_, index) => summary(`project-${index}`, `项目记录 ${index}`, { workspaceGrantId: "project" }));
  await service(page, [...chats, ...projectChats]);
  await page.route(/\/api\/conversations(?:\?.*)?$/, route => {
    const project = new URL(route.request().url()).searchParams.get("group") === "project";
    return route.fulfill({ json: { data: project ? projectChats : chats, pageInfo: { nextCursor: null }, workspaces: [
      { id: "project", label: "样例项目", realPath: "D:/Project", hasActiveConversations: true },
    ] } });
  });

  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  await sidebar.getByRole("button", { name: "样例项目", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "项目记录 0", exact: true })).toBeInViewport();
  const outer = sidebar.locator(".sidebar-chats-scroll");
  const list = sidebar.getByRole("region", { name: "会话", exact: true }).locator(".sidebar-chat-group-scroll");
  const last = list.getByRole("button", { name: "会话记录 0", exact: true });
  const position = () => list.evaluate(node => {
    const outer = node.closest(".sidebar-chats-scroll")!;
    return { inner: node.scrollTop, remaining: node.scrollHeight - node.clientHeight - node.scrollTop, outer: outer.scrollTop };
  });
  await expect(list).toHaveAttribute("data-edges", "bottom");
  const bounds = (await outer.boundingBox())!;
  const groupBounds = (await list.boundingBox())!;
  // Move the pointer without Playwright scrolling the clipped group into view.
  await page.mouse.move(groupBounds.x + groupBounds.width / 2, Math.max(bounds.y, groupBounds.y) + 20);
  const before = await position();
  // The expanded project makes the viewport shorter than its eight-row slot,
  // even for a group that would otherwise have no overflow.
  expect(before.remaining).toBeGreaterThan((count - 8) * 29);
  await page.mouse.wheel(0, before.remaining - 12);
  await expect(last).toBeInViewport();
  await expect(last).not.toBeInViewport({ ratio: 1 });

  // The last part of the last row is still reachable in this group.
  await page.mouse.wheel(0, 240);
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect.poll(position).toMatchObject({ remaining: 0, outer: before.outer });
  await page.mouse.wheel(0, 240);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await position()).outer).toBe(before.outer);

  // Scrolling the gutter moves the project and conversation groups as units.
  await page.mouse.wheel(0, -2_000);
  await expect.poll(async () => (await position()).inner).toBe(0);
  await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, 2_000);
  await expect.poll(async () => (await position()).outer).toBeGreaterThan(before.outer);
  expect((await position()).inner).toBe(0);
  await expect(sidebar.getByRole("link", { name: "管理全部会话" })).toBeInViewport();
});

test("the conversation answering in this window shows it, and stops when the answer ends", async ({ page }) => {
  await panels(page);
  await service(page, [summary("talk", "Talk")]);
  await page.route("**/api/conversations/talk/messages", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: [] } });
    const body = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { data: { id: `row-${body.clientMessageId}`, clientMessageId: body.clientMessageId, role: body.role, content: body.content, createdAt: now } } });
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/chat", async route => {
    await held;
    const chunks = [{ type: "start", messageId: "answer" }, { type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: "Done" }, { type: "text-end", id: "a" }, { type: "finish", finishReason: "stop" }];
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });
  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  const row = sidebar.getByRole("button", { name: /^Talk/ });
  await expect(chatTitle(page)).toHaveText("Talk");
  await page.getByPlaceholder(/输入你的问题/).fill("Hello");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(row).toHaveAccessibleName(/正在回答/);
  await expect(row.locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "working");
  release();
  await expect(page.getByText("Done", { exact: true })).toBeVisible();
  await expect(row.locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", /.+/);
});

test("a slow sidebar refresh cannot restore an unread dot after another window read the new reply", async ({ page }) => {
  await page.clock.install();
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
  await panels(page);
  const current = summary("current", "当前会话");
  const other = summary("other", "另一会话", { unread: false });
  const patches = await service(page, [current, other]);
  await page.goto("/chat");
  const sidebar = await openRecentConversations(page);
  await expect(chatTitle(page)).toHaveText(current.title);
  await expect(sidebar.getByRole("button", { name: other.title, exact: true })).toBeVisible();
  await page.clock.pauseAt(Date.now() + 1000);

  // The first page sees a new reply. This window still has the previous, read row.
  Object.assign(other, { title: "更新后的会话", messageCount: 2, unread: true });
  const snapshot = [current, { ...other }];
  let listReads = 0;
  page.on("request", request => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/conversations") listReads++;
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    await held;
    await route.fulfill({ json: { data: snapshot, pageInfo: { nextCursor: null } } });
  }, { times: 1 });
  try {
    const refresh = page.waitForRequest("**/api/conversations");
    await page.evaluate(() => {
      Reflect.get(window, "notices").dispatchEvent(new MessageEvent("changed", { data: "{}" }));
      window.dispatchEvent(new Event("focus"));
    });
    await refresh;
    other.unread = false;
    await page.evaluate(id => {
      Reflect.get(window, "notices").dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ readIds: [id] }) }));
    }, other.id);
    await page.clock.runFor(200);
  } finally { release(); await page.clock.resume(); }

  // Wait for the new title so the initially absent dot cannot satisfy the check.
  const updated = sidebar.getByRole("button", { name: /^更新后的会话/ });
  await expect(updated).toHaveAccessibleName(other.title);
  await expect(updated.locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", "unread");
  expect(listReads).toBe(1);
  await expect(chatTitle(page)).toHaveText(current.title);
  expect(patches).toEqual([]);
});
