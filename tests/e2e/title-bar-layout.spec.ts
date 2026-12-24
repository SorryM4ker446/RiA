import { test as base, expect, type Page } from "@playwright/test";
import { openWorkspace } from "../helpers/workspace-entry";
import { browserApi } from "../helpers/browser-api";
import { startStandaloneServer } from "../helpers/standalone-server";
import { watchLayout, expectSteady } from "../helpers/layout-watch";
import { chooseTemplate } from "../helpers/chat-header";
import { configureOfflineModels } from "../helpers/model-fixture";
import { tmpdir } from "node:os";
import { join } from "node:path";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});

async function open(page: Page, origin: string, path: string) {
  await openWorkspace(page, origin);
  await page.goto(origin + path);
  expect(page.viewportSize()!.width, "this test needs the desktop conversation rail").toBeGreaterThanOrEqual(1280);
  await expect(page.locator(".workspace-topbar:visible")).toHaveCount(1);
  await expect(page.locator("main")).toBeVisible();
}

test("the top row starts at the window edge and owns its content row", { tag: "@integration" }, async ({ page, app }) => {
  await open(page, app.origin, "/tasks");
  const geometry = await page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".workspace-shell")!;
    const rail = document.querySelector<HTMLElement>(".workspace-rail")!;
    const bar = [...document.querySelectorAll<HTMLElement>(".workspace-topbar")].find(node => node.getClientRects().length > 0)!;
    const content = document.querySelector<HTMLElement>(".workspace-content")!;
    return {
      rootPaddingTop: getComputedStyle(root).paddingTop,
      rootTop: root.getBoundingClientRect().top,
      railTop: rail.getBoundingClientRect().top,
      railPaddingTop: getComputedStyle(rail).paddingTop,
      barTop: bar.getBoundingClientRect().top,
      barHeight: bar.getBoundingClientRect().height,
      barBottom: bar.getBoundingClientRect().bottom,
      barBackground: getComputedStyle(bar).backgroundColor,
      rootBackground: getComputedStyle(root).backgroundColor,
      mainBackground: getComputedStyle(document.querySelector(".workspace-main")!).backgroundColor,
      contentBackground: getComputedStyle(content).backgroundColor,
      contentTop: content.getBoundingClientRect().top,
      contentBottom: content.getBoundingClientRect().bottom,
      viewportHeight: innerHeight,
    };
  });
  expect(geometry.rootPaddingTop).toBe("0px");
  expect(geometry.rootTop).toBe(0);
  expect(geometry.railTop).toBe(0);
  expect(geometry.railPaddingTop).toBe("0px");
  expect(geometry.barTop).toBe(0);
  expect(geometry.barHeight).toBe(44);
  expect(geometry.contentTop).toBe(geometry.barBottom);
  expect(geometry.contentBottom).toBe(geometry.viewportHeight);
  expect(geometry.barBackground).toBe("rgba(0, 0, 0, 0)");
  expect(geometry.mainBackground).toBe(geometry.contentBackground);
  expect(geometry.mainBackground).toBe(geometry.rootBackground);
});

test("floating layers that can reach the window's drag band opt out of it", async ({ page, app }) => {
  await open(page, app.origin, "/chat");
  // The desktop window hands clicks in a drag region to the window; the browser has none, so check what it reads.
  const region = (selector: string) => page.locator(selector).first().evaluate(node => getComputedStyle(node).getPropertyValue("-webkit-app-region"));
  await page.getByRole("combobox", { name: "聊天模式", exact: true }).click();
  await expect(page.getByRole("listbox")).toBeVisible();
  expect(await region("[data-radix-popper-content-wrapper]")).toBe("no-drag");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+K");
  await expect(page.locator(".command-palette")).toBeVisible();
  expect(await region(".command-palette")).toBe("no-drag");
});

test("the sidebar's conversations sit beside the canvas rather than over it", { tag: "@integration" }, async ({ page, app }) => {
  await open(page, app.origin, "/chat");
  const list = page.getByRole("complementary", { name: "会话列表", exact: true });
  await expect(list).toBeVisible();
  const canvas = (await page.locator(".chat-canvas").boundingBox())!;
  const box = (await list.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(canvas.x);
  expect(box.y).toBeGreaterThanOrEqual(44);
  await page.getByRole("link", { name: "任务", exact: true }).click();
  await expect(page).toHaveURL(app.origin + "/tasks");
  await expect(page.getByRole("heading", { name: "任务", exact: true })).toBeVisible();
  // Still there on another page.
  await expect(list).toBeVisible();
});

test("the brand stays clickable inside the drag row", { tag: "@integration" }, async ({ page, app }) => {
  await open(page, app.origin, "/media");
  const brand = page.getByRole("link", { name: "RiA", exact: true }).first();
  await expect(brand).toBeVisible();
  // The top row is a window drag region, and a drag region swallows clicks on
  // whatever sits under it unless that element opts out. Verify the opt-out is
  // present in the stylesheet, since no browser build renders the strip.
  const optedOut = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      let rules: CSSRuleList; try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of rules) {
        if (rule.cssText && /desktop-titlebar-interactive/.test(rule.cssText) && /no-drag/.test(rule.cssText)) return true;
      }
    }
    return false;
  });
  expect(optedOut, "the .desktop-titlebar-interactive no-drag rule is missing").toBe(true);
  await brand.click();
  await expect(page).toHaveURL(`${app.origin}/chat`);
});

for (const locale of ["zh-CN", "en-US"] as const) {
  test(`navigation labels remain fully visible on desktop and pinned on a narrow window in ${locale}`, async ({ page, app }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.addInitScript(value => localStorage.setItem("ui:locale", value), locale);
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/media`);
    await expect(page).toHaveTitle("RiA");
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    const english = locale === "en-US";
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 860 });
      // A narrow window starts with the sidebar folded; pinning it puts it in place.
      if (width < 1024) await page.getByRole("button", { name: english ? "Expand sidebar" : "展开侧边栏", exact: true }).click();
      const nav = page.getByRole("navigation", { name: english ? "Workspace navigation" : "工作区导航", exact: true });
      await expect(nav).toBeVisible();
      const current = nav.getByRole("link", { name: english ? "Media library" : "媒体资源库", exact: true });
      await expect(current).toHaveAttribute("aria-current", "page");
      const labels = await nav.locator(".workspace-nav-link span").evaluateAll(nodes => nodes.map(node => {
        const label = node as HTMLElement;
        const box = label.getBoundingClientRect();
        const link = label.closest("a")!.getBoundingClientRect();
        return { text: label.textContent, clippedX: label.scrollWidth > label.clientWidth + 1, clippedY: label.scrollHeight > label.clientHeight + 1, outside: box.left < link.left - 1 || box.right > link.right + 1 || box.top < link.top - 1 || box.bottom > link.bottom + 1 };
      }));
      expect(labels.length).toBeGreaterThan(0);
      expect(labels.filter(label => label.clippedX || label.clippedY || label.outside), `clipped navigation at ${width}px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator(".workspace-rail:visible").screenshot({ path: join(tmpdir(), `ria-navigation-${locale}-${width}.png`) });
      if (width < 1024) {
        // Pinned, it stays in place from page to page.
        await nav.getByRole("link", { name: english ? "Knowledge" : "知识库", exact: true }).click();
        await expect(page).toHaveURL(`${app.origin}/knowledge`);
        await expect(nav).toBeVisible();
      }
    }
    expect(errors).toEqual([]);
  });
}

test("the conversation's top bar still moves the window beside its title", async ({ page, app }) => {
  await open(page, app.origin, "/chat");
  const header = page.locator(".workspace-topbar .chat-header");
  await expect(header).toBeVisible();
  // The header opts out of the drag region, so it may only cover what it shows, not the row up to the search box.
  const [box, search] = await Promise.all([header.boundingBox(), page.locator(".command-search").boundingBox()]);
  expect(box!.x + box!.width).toBeLessThan(search!.x - 120);
});

test("the top bar shows a short title in full at desktop and compact widths", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const stored = "你好啊";
  const chat = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: stored, titleSource: "auto" })).body.data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const title = page.locator(".workspace-topbar .chat-title-text");
  await expect(title).toBeVisible();
  await expect(title).toHaveText(stored);
  await expect(page.locator(".sidebar-chat-title").filter({ hasText: stored })).toBeVisible();
  for (const width of [1280, 1024, 960, 900, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const { clientWidth, scrollWidth } = await title.evaluate(node => ({ clientWidth: node.clientWidth, scrollWidth: node.scrollWidth }));
    expect(clientWidth, `${width}px`).toBeGreaterThanOrEqual(scrollWidth);
  }
});

test("short chat and template names fit at the desktop minimum width with the sidebar pinned", async ({ page, app }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const created = await browserApi(page, "/api/conversations", "POST", { title: "你好啊", assistantTemplateId: "builtin_writing" });
  expect(created.status).toBe(201);
  await page.goto(`${app.origin}/chat?conversationId=${created.body.data.id}`);
  await expect(page).toHaveTitle("RiA");
  await expect(page.getByRole("main")).toBeVisible();
  await page.setViewportSize({ width: 900, height: 800 });
  await page.getByRole("button", { name: "展开侧边栏", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-rail-pinned", "true");

  const header = page.locator(".workspace-topbar .chat-header");
  const title = header.locator(".chat-title");
  const template = header.locator(".chat-header-meta");
  const search = page.locator(".command-search");
  const measurements = () => header.evaluate(node => {
    const button = node.querySelector<HTMLButtonElement>(".chat-title")!;
    const text = button.querySelector<HTMLElement>(".chat-title-text")!;
    const arrow = button.querySelector("svg")!;
    const name = node.querySelector<HTMLElement>(".chat-header-meta")!;
    const box = button.getBoundingClientRect();
    const icon = arrow.getBoundingClientRect();
    return {
      slot: node.parentElement!.clientWidth,
      pill: box.width, trailingSpace: box.right - icon.right,
      titleWidth: text.clientWidth, titleTextWidth: text.scrollWidth,
      templateWidth: name.clientWidth, templateTextWidth: name.scrollWidth,
    };
  });

  await expect(title.locator(".chat-title-text")).toHaveText("你好啊");
  for (const name of ["写作助理", "知识问答助理", "资料研究助理"]) {
    await expect(template).toBeVisible();
    if (await template.textContent() !== name) await chooseTemplate(page, name);
    await expect(template).toHaveText(name);
    const layout = await measurements();
    expect(layout.templateWidth, `${name}: ${JSON.stringify(layout)}`).toBeGreaterThanOrEqual(layout.templateTextWidth);
    expect(layout.titleWidth).toBeGreaterThanOrEqual(layout.titleTextWidth);
    expect(layout.trailingSpace).toBeLessThanOrEqual(10);
  }

  const closed = await title.boundingBox();
  await title.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio", { name: "资料研究助理", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(title.locator("svg")).toHaveCSS("rotate", "180deg");
  expect(await title.boundingBox()).toEqual(closed);
  await info.attach("narrow-title-menu", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(title).toBeFocused();
  await expect(title.locator("svg")).toHaveCSS("rotate", "0deg");
  await title.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  expect((await header.boundingBox())!.x + (await header.boundingBox())!.width).toBeLessThan((await search.boundingBox())!.x);
  await search.click();
  await expect(page.locator(".command-palette")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_SLOW_PROVIDER 检查标题布局");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const generating = header.getByText("生成中", { exact: true });
  await expect(generating).toBeVisible();
  for (const state of ["generating", "finished"]) {
    if (state === "finished") await expect(generating).toBeHidden();
    const layout = await measurements();
    expect(layout.titleWidth).toBe(layout.titleTextWidth);
    expect(layout.templateWidth).toBe(layout.templateTextWidth);
  }
  expect(errors).toEqual([]);
});

test("the top bar displays both names when they fit and keeps a long English template accessible", async ({ page, app }) => {
  await page.addInitScript(() => localStorage.setItem("ui:locale", "en-US"));
  await openWorkspace(page, app.origin);
  const chat = await browserApi(page, "/api/conversations", "POST", { title: "Hi", assistantTemplateId: "builtin_writing" });
  expect(chat.status).toBe(201);
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto(`${app.origin}/chat?conversationId=${chat.body.data.id}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  const header = page.locator(".workspace-topbar .chat-header");
  const template = header.locator(".chat-header-meta");
  await expect(template).toHaveText("Writing assistant");
  expect(await template.evaluate(node => node.clientWidth >= node.scrollWidth)).toBe(true);

  const name = "Archive and primary-source research assistant for reports";
  const created = await browserApi(page, "/api/assistants", "POST", { name, instructions: "Help with research.", tools: [] });
  expect(created.status).toBe(201);
  const long = await browserApi(page, "/api/conversations", "POST", {
    title: "Summarize quarterly sales and identify the fastest segment",
    assistantTemplateId: created.body.data.id,
  });
  expect(long.status).toBe(201);
  await page.goto(`${app.origin}/chat?conversationId=${long.body.data.id}`);
  await expect(template).toHaveText(name);
  expect(await template.evaluate(node => node.clientWidth < node.scrollWidth)).toBe(true);
  const title = header.locator(".chat-title");
  await expect(title.locator(".chat-title-text")).toHaveText(long.body.data.title);
  expect((await title.locator(".chat-title-text").boundingBox())!.width).toBeGreaterThan(24);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await title.focus();
  await title.press("Enter");
  await expect(title.locator("svg")).toHaveCSS("transition-duration", "0s");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio", { name, exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(menu).toContainText(long.body.data.title);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("an automatic title stays readable when the generating badge disappears and the new title arrives", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const created = await browserApi(page, "/api/conversations", "POST", { title: "你好", titleSource: "auto" });
  expect(created.status).toBe(201);
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto(`${app.origin}/chat?conversationId=${created.body.data.id}`);
  const header = page.locator(".workspace-topbar .chat-header");
  const title = header.locator(".chat-title-text");
  const generating = header.getByText("生成中", { exact: true });
  const readable = () => title.evaluate(node => node.clientWidth >= node.scrollWidth);
  await expect(title).toHaveText("你好");
  expect(await readable()).toBe(true);
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_SLOW_PROVIDER OFFLINE_TITLE 整理销售数据");
  const layout = await watchLayout(page, { bar: ".workspace-topbar", input: ".chat-dock form" });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(generating).toBeVisible();
  expect(await readable()).toBe(true);
  await expect(generating).toBeHidden();
  expect(await readable()).toBe(true);
  await expect(title).toHaveText("离线标题·整理销售数据");
  expect(await readable()).toBe(true);
  const record = await layout.read();
  expectSteady(record, "bar");
  expectSteady(record, "input");
});

test("a long conversation title keeps room to be read in a narrow window, can be read in full, and leaves the row to move the window", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const long = "整理第三季度各区域销售数据并找出增长最快的三个产品线以及原因分析和下季度建议";
  const chat = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: long })).body.data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const title = page.locator(".workspace-topbar .chat-title");
  await expect(title).toBeVisible();
  // One source, one shortening: the service's, the same in the top row and the conversation list.
  const stored = chat.title as string;
  expect(stored.startsWith(long.slice(0, 40))).toBe(true);
  await expect(title.locator(".chat-title-text")).toHaveText(stored);
  for (const width of [1280, 960, 900]) {
    await page.setViewportSize({ width, height: 800 });
    const text = (await title.locator(".chat-title-text").boundingBox())!;
    // At least about seven characters stay readable.
    expect(text.width, `${width}px`).toBeGreaterThanOrEqual(80);
    const [header, search] = await Promise.all([page.locator(".workspace-topbar .chat-header").boundingBox(), page.locator(".command-search").boundingBox()]);
    expect(header!.x + header!.width, `${width}px`).toBeLessThanOrEqual(search!.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  // Cut short, it can be read in full: the app's tooltip shows the whole title.
  await title.locator(".chat-title-text").hover();
  await expect(page.getByRole("tooltip")).toHaveText(stored);
  // The full title is also available when opening the menu from the keyboard.
  await title.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toContainText(stored);
});
