import { expect, test, type Page } from "@playwright/test";
import { useLightTheme } from "../helpers/theme";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { openRecentConversations } from "../helpers/conversations";
import { waitForLayoutAnimations } from "../helpers/layout-watch";

const screenshots = join(tmpdir(), "ria-message-navigation-qa");
const now = "2026-10-20T00:00:00Z";
const summary = (id: string) => ({ id, title: id === "a" ? "产品页面设计" : "另一段对话", messageCount: 24, lastMessageAt: now });
const history = (prefix = "a", start = 0, count = 24) => Array.from({ length: count }, (_, offset) => {
  const index = start + offset;
  const question = ["帮我整理一下首页的布局方向", "导航和内容区域应该怎么划分？", "希望页面保持简洁，减少重复的信息", "再完善一下窄屏下的阅读体验"];
  const content = index % 2 === 0 ? `${question[(index / 2) % question.length]} · ${index + 1}`
    : `第 ${index + 1} 段建议\n\n${"保留清楚的层级，让主要操作更容易找到。每个区域只承担必要的内容，细节按需展开。\n\n".repeat(7)}`;
  return { id: `${prefix}-${index}`, clientMessageId: `${prefix}-${index}`, role: index % 2 === 0 ? "user" : "assistant", content, createdAt: now };
});

async function panels(page: Page) {
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" }) }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: { data: [] } }));
  await page.addInitScript(() => localStorage.setItem("chat:last-active-id", "a"));
}

const mark = (page: Page, id: string) => page.locator(`[data-message-mark="${id}"]`);
const anchor = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);
async function expectLocated(page: Page, id: string) {
  await expect(anchor(page, id)).not.toBeFocused();
  await expect.poll(() => anchor(page, id).evaluate(element => {
    const panel = element.closest(".chat-transcript")!;
    return Math.abs(element.getBoundingClientRect().top - panel.getBoundingClientRect().top - 20);
  })).toBeLessThan(3);
  await expect(anchor(page, id).locator("article")).toHaveCSS("outline-style", "none");
}

test("desktop markers preview and locate messages with mouse and keyboard while scrolling tracks the reader", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto("/chat");
  await expect(page).toHaveURL(/\/chat$/); await expect(page).toHaveTitle(/RiA/);
  const nav = page.getByRole("navigation", { name: "当前对话定位" });
  await expect(nav).toBeVisible(); await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  await expect(page.locator("[data-message-mark]")).toHaveCount(12);
  await expect(mark(page, "a-1")).toHaveCount(0);
  await expect(nav).not.toContainText(/\d+\s*\/\s*\d+/);
  await expect(nav).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  // Painted length: the current mark is the long one (it is scaled, so its layout never changes).
  await expect.poll(async () => Math.round((await mark(page, "a-22").locator("span").boundingBox())!.width)).toBe(16);
  await expect.poll(async () => Math.round((await mark(page, "a-20").locator("span").boundingBox())!.width)).toBe(8);
  const rail = (await nav.boundingBox())!, frame = (await page.locator(".chat-transcript-frame").boundingBox())!;
  expect(rail.x - frame.x).toBeLessThan(16); expect(rail.width).toBeLessThanOrEqual(28); expect(rail.height).toBeLessThanOrEqual(224);
  await mark(page, "a-0").hover();
  const preview = page.locator(".message-nav-preview");
  await expect(preview).toContainText("帮我整理一下首页的布局方向");
  await expect(preview).toContainText("第 2 段建议");
  await expect(preview).toHaveCSS("animation-name", "message-preview-in");
  // Moving down the rail onto another mark, the current one included, previews that mark.
  for (const [id, text] of [["a-16", "· 17"], ["a-22", "· 23"], ["a-18", "· 19"]]) {
    const box = (await mark(page, id).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    await expect(preview).toContainText(text);
  }
  await page.evaluate(() => {
    const nav = document.querySelector('.message-navigator')!;
    const locations: string[] = [];
    const observer = new MutationObserver(() => {
      const id = nav.querySelector<HTMLElement>('[data-message-mark][aria-current="location"]')?.dataset.messageMark;
      if (id) locations.push(id);
    });
    observer.observe(nav, { subtree: true, attributes: true, attributeFilter: ["aria-current"] });
    (window as Window & { finishLocationTrace?: () => string[] }).finishLocationTrace = () => { observer.disconnect(); return locations; };
  });
  await mark(page, "a-0").click(); await expectLocated(page, "a-0");
  const selected = await page.evaluate(() => (window as Window & { finishLocationTrace?: () => string[] }).finishLocationTrace!());
  expect([...new Set(selected)]).toEqual(["a-0"]);
  await mark(page, "a-22").click();
  await page.mouse.move(800, 400); await page.mouse.wheel(0, -600);
  await expect(mark(page, "a-22")).not.toHaveAttribute("aria-current", "location");
  await page.mouse.move(300, 100);
  await expect(preview).toHaveCount(0);
  await mark(page, "a-0").focus(); await page.keyboard.press("ArrowDown");
  await expect(mark(page, "a-2")).toBeFocused();
  await page.keyboard.press("Enter"); await expectLocated(page, "a-2");
  await expect(mark(page, "a-2")).toHaveAttribute("aria-current", "location");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
  await mark(page, "a-2").focus(); await page.keyboard.press("Home");
  await expect(mark(page, "a-0")).toBeFocused();
  await page.keyboard.press("Escape"); await expect(preview).toHaveCount(0);
  await page.locator(".chat-transcript").evaluate(panel => { panel.scrollTop = panel.scrollHeight; });
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  await page.getByRole("button", { name: "打开对话目录", exact: true }).click();
  const outline = page.getByRole("dialog", { name: "对话目录", exact: true });
  await expect(outline.locator("[data-location-id]")).toHaveCount(12);
  await expect(outline).not.toContainText("按提问定位");
  await expect(outline).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(outline).not.toContainText("第 2 段建议");
  expect((await outline.locator('[data-location-id="a-0"]').boundingBox())!.height).toBeLessThanOrEqual(32);
  await outline.getByRole("button", { name: "定位提问 2：导航和内容区域应该怎么划分？ · 3", exact: true }).click();
  await expect(outline).toBeHidden(); await expectLocated(page, "a-2");
  await mkdir(screenshots, { recursive: true });
  await mark(page, "a-2").hover();
  await expect(preview).toBeVisible();
  await page.screenshot({ path: join(screenshots, "desktop-dark.png"), animations: "disabled" });
  await page.mouse.move(300, 100);
  await useLightTheme(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mark(page, "a-4").click(); await expectLocated(page, "a-4");
  await page.mouse.move(800, 100); await expect(preview).toHaveCount(0);
  await expect(mark(page, "a-4").locator("span")).toHaveCSS("transition-duration", "0s");
  await page.screenshot({ path: join(screenshots, "desktop-light.png"), animations: "disabled" });
  expect(errors).toEqual([]);
  await expect(page.locator("nextjs-portal")).toHaveCount(0);
});

test("narrow screens use a compact outline that preserves the composer and can load earlier messages without losing position", async ({ page }) => {
  await panels(page); await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  let olderCalls = 0;
  await page.route(/\/api\/conversations\/a\/messages(?:\?.*)?$/, route => {
    const older = new URL(route.request().url()).searchParams.has("cursor");
    if (older) olderCalls++;
    return route.fulfill({ json: { data: older ? history("a", 0, 10) : history("a", 10, 14), pageInfo: { nextCursor: older ? null : "older", hasMore: !older } } });
  });
  await page.goto("/chat");
  await expect(page.getByRole("navigation", { name: "当前对话定位" })).toBeVisible();
  await expect(page.locator(".message-nav-track")).toBeHidden(); expect(olderCalls).toBe(0);
  const before = (await page.locator(".composer-surface").boundingBox())!;
  await page.getByPlaceholder(/输入你的问题/).fill("保留这份草稿");
  await page.getByRole("button", { name: "打开对话目录", exact: true }).click();
  const outline = page.getByRole("dialog", { name: "对话目录", exact: true });
  await expect(outline.locator("[data-location-id]")).toHaveCount(7);
  const readerBefore = await anchor(page, "a-23").evaluate(element => element.getBoundingClientRect().top);
  await outline.getByRole("button", { name: "加载更早的定位", exact: true }).click();
  await expect(outline.locator("[data-location-id]")).toHaveCount(12); expect(olderCalls).toBe(1);
  expect(await anchor(page, "a-23").evaluate(element => element.getBoundingClientRect().top)).toBeCloseTo(readerBefore, 0);
  await outline.getByRole("button", { name: "定位提问 1：帮我整理一下首页的布局方向 · 1", exact: true }).click();
  await expectLocated(page, "a-0");
  await expect(page.getByPlaceholder(/输入你的问题/)).toHaveValue("保留这份草稿");
  const after = (await page.locator(".composer-surface").boundingBox())!;
  expect(after.x).toBe(before.x); expect(after.width).toBe(before.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mkdir(screenshots, { recursive: true });
  await page.getByRole("button", { name: "打开对话目录", exact: true }).click();
  await page.screenshot({ path: join(screenshots, "mobile-outline.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "打开对话目录", exact: true })).toBeFocused();
});

test("in the desktop window the preview is frosted glass that blurs the transcript behind it", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await page.goto("/chat");
  await page.evaluate(() => { document.documentElement.dataset.desktopRuntime = "true"; });
  await mark(page, "a-16").hover();
  const preview = page.locator(".message-nav-preview");
  await expect(preview).toContainText("· 17");
  const surface = await preview.evaluate(element => {
    const style = getComputedStyle(element);
    // Any of these on an ancestor makes it the backdrop root, and the blur no longer reaches the transcript.
    const roots: string[] = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      const own = getComputedStyle(node);
      if (own.clipPath !== "none" || own.filter !== "none" || own.backdropFilter !== "none" || own.maskImage !== "none" || Number(own.opacity) < 1) roots.push(node.tagName);
    }
    return { alpha: Number(style.backgroundColor.match(/[\d.]+(?=\)$)/)?.[0] ?? 1), blur: style.backdropFilter.includes("blur("), roots };
  });
  expect(surface.alpha).toBeLessThan(1);
  expect(surface).toMatchObject({ blur: true, roots: [] });
  // The window keeps its rounded corners without clipping the page.
  await expect(page.locator(".workspace-shell")).toHaveCSS("border-radius", "14px");
});

test("switching conversations removes old locations during loading and ignores an obsolete older page", async ({ page }) => {
  await panels(page); await page.setViewportSize({ width: 1440, height: 960 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a"), summary("b")] } }));
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  await page.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) { entered(); await gate; return route.fulfill({ json: { data: history("stale", 0, 4) } }); }
    const isA = url.pathname.includes("/a/");
    return route.fulfill({ json: { data: history(isA ? "a" : "b", 0, 4), pageInfo: { nextCursor: isA ? "old-a" : null, hasMore: isA } } });
  });
  try {
    await page.goto("/chat"); await expect(mark(page, "a-2")).toBeVisible();
    const nav = page.getByRole("navigation", { name: "当前对话定位" });
    await expect(nav.getByRole("button", { name: "加载更早的定位", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "加载更早消息", exact: true }).click(); await started;
    await openRecentConversations(page); await page.getByRole("button", { name: /^另一段对话/ }).click();
    await expect(mark(page, "b-2")).toBeVisible(); await expect(mark(page, "a-0")).toHaveCount(0);
    const response = page.waitForResponse(/messages\?cursor=/); release(); await (await response).finished();
    await expect(page.locator("[data-message-mark]")).toHaveCount(2);
    await expect(mark(page, "stale-0")).toHaveCount(0);
    await mark(page, "b-0").click(); await expectLocated(page, "b-0");
  } finally { release(); }
});

type StreamWindow = Window & { navigationStream: {
  started: boolean; pendingId?: string; emit: (chunks: object[], finish?: boolean) => void;
} };

async function delayedReply(page: Page, { holdReceipts = false } = {}) {
  await page.addInitScript(holdReceipts => {
    const original = window.fetch.bind(window), encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const stream: StreamWindow["navigationStream"] = { started: false, emit(chunks: object[], finish = false) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      if (finish) { controller.enqueue(encoder.encode("data: [DONE]\n\n")); controller.close(); }
    } };
    (window as unknown as StreamWindow).navigationStream = stream;
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname !== "/api/chat") return original(input, init);
      stream.started = true;
      return new Response(new ReadableStream<Uint8Array>({ start(value) {
        controller = value;
        const id = JSON.parse(String(init?.body)).messages.at(-1).id;
        if (holdReceipts) stream.pendingId = id;
        else stream.emit([{ type: "data-submission-saved", data: id, transient: true }]);
      } }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
    };
  }, holdReceipts);
}

for (const [layout, restore] of [
  ["", false],
  [" when the reply shrinks", false],
  [" when the reply shrinks and grows back", true],
] as const) test(`saving a queued question never replays the previous manual send's scroll${layout}`, async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await delayedReply(page, { holdReceipts: true });
  await page.goto("/chat");
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  const transcript = page.getByTestId("message-list");
  const gap = () => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop);
  const draft = page.locator("textarea[data-chat-draft]");
  const answer = async (question: string, id: string, text: string) => {
    const prompt = transcript.getByText(question, { exact: true });
    await expect(prompt).toBeInViewport();
    const promptId = await prompt.evaluate(node => node.closest<HTMLElement>("[data-message-id]")!.dataset.messageId);
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.pendingId)).toBe(promptId);
    await page.evaluate(chunks => (window as unknown as StreamWindow).navigationStream.emit(chunks), [
      { type: "data-submission-saved", data: promptId, transient: true },
      { type: "start", messageId: id }, { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: (text + "\n\n").repeat(40) },
    ]);
    await expect(anchor(page, id)).toContainText(text);
    await expect.poll(gap).toBeLessThanOrEqual(2);
  };
  await draft.fill("第一个问题");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await answer("第一个问题", "first-answer", "第一段回复。");
  await draft.fill("排队的问题");
  if (layout) await waitForLayoutAnimations(transcript);
  // Settle the answer and open the queue in the same frame. Reading the
  // scroll offset forces Chromium to apply the first layout before the second.
  const movement = layout && await transcript.evaluateHandle((panel, restore) => {
    const state = { clamped: false };
    document.addEventListener("keydown", () => {
      const row = panel.querySelector<HTMLElement>('[data-message-id="first-answer"]')!;
      const before = panel.scrollTop;
      const style = row.style.cssText;
      row.style.height = `${row.offsetHeight - 24}px`;
      row.style.overflow = "hidden";
      state.clamped = panel.scrollTop < before;
      if (restore) row.style.cssText = style;
    }, { capture: true, once: true });
    return state;
  }, restore);
  await draft.press("Enter");
  await expect(page.getByRole("list", { name: "排队中的消息" })).toContainText("排队的问题");
  if (movement) {
    expect(await movement.evaluate(state => state.clamped)).toBe(true);
    await movement.dispose();
    await expect.poll(gap).toBeLessThanOrEqual(2);
  }
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
  ], true));
  await answer("排队的问题", "next-answer", "第二段回复。");
});

for (const interaction of ["scrolling inside reasoning", "selecting the current question"] as const) {
  test(`${interaction} at the bottom keeps the transcript following new output`, async ({ page }) => {
    await panels(page);
    await page.setViewportSize({ width: 1120, height: 760 });
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
    await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
    await delayedReply(page);
    await page.goto("/chat");
    await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
    const transcript = page.getByTestId("message-list");
    const gap = () => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop);
    const emit = (chunks: object[]) => page.evaluate(parts => (window as unknown as StreamWindow).navigationStream.emit(parts), chunks);
    await page.locator("textarea[data-chat-draft]").fill("继续完善这个方案");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
    await emit([
      { type: "start", messageId: "live-answer" }, { type: "reasoning-start", id: "r" },
      { type: "reasoning-delta", id: "r", delta: "逐条检查设计细节。\n".repeat(100) },
    ]);
    const body = transcript.locator(".message-reasoning-body");
    await expect(body).toBeVisible();
    await waitForLayoutAnimations(transcript);
    await expect.poll(gap).toBeLessThanOrEqual(2);
    if (interaction === "scrolling inside reasoning") {
      const start = await body.evaluate(node => node.scrollTop);
      expect(start).toBeGreaterThan(100);
      await body.hover();
      await page.mouse.wheel(0, -100);
      await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeLessThan(start);
    } else {
      await page.getByRole("button", { name: /定位提问 13：继续完善这个方案/ }).click();
    }
    expect(await gap()).toBeLessThanOrEqual(2);
    await emit([
      { type: "reasoning-end", id: "r" }, { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "整理设计细节。\n\n".repeat(36) },
    ]);
    await expect(anchor(page, "live-answer")).toContainText("整理设计细节。");
    await expect.poll(gap).toBeLessThanOrEqual(2);
    await expect(page.getByRole("button", { name: "回到最新", exact: true })).toHaveCount(0);
  });
}

test("a refused send before the first smooth scroll frame restores the draft and bottom following", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  let refuse!: () => void;
  const gate = new Promise<void>(resolve => { refuse = resolve; });
  await page.route("**/api/chat", async route => {
    const message = route.request().postDataJSON().messages.at(-1);
    await gate;
    await route.fulfill({ status: 400, json: { error: {
      code: "VALIDATION_ERROR", message: "Refused", details: { unsavedMessageId: message.id },
    } } });
  });
  await page.goto("/chat");
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  const transcript = page.getByTestId("message-list");
  const gap = () => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop);
  const draft = page.locator("textarea[data-chat-draft]");
  const text = "长消息开头\n\n" + "这一段需要完整保留。\n\n".repeat(60) + "长消息结尾";
  await draft.fill(text);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  // Hold only the native animation. Its cancellation and all layout scrolls are real.
  await transcript.evaluate(panel => {
    const scroll = panel.scrollTo.bind(panel);
    panel.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      if (typeof options === "number") scroll(options, y ?? 0);
      else if (options?.behavior === "smooth") panel.setAttribute("data-send-started", "");
      else scroll(options);
    };
  });
  try {
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(transcript).toHaveAttribute("data-send-started", "");
    await expect(transcript).toContainText("长消息开头");
  } finally { refuse(); }
  await expect(draft).toHaveValue(text);
  await expect(transcript.locator("[data-message-id]")).toHaveCount(24);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await page.setViewportSize({ width: 1120, height: 580 });
  await expect.poll(gap).toBeLessThanOrEqual(2);
});

test("locating an earlier message during streaming preserves reading position and returning to latest resumes following", async ({ page }) => {
  await panels(page); await page.setViewportSize({ width: 1440, height: 960 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await delayedReply(page);
  await page.goto("/chat"); await expect(mark(page, "a-22")).toBeVisible();
  const latest = page.getByRole("button", { name: "回到最新", exact: true });
  const transcript = page.getByTestId("message-list");
  await transcript.hover();
  await page.mouse.wheel(0, -1000);
  await expect(mark(page, "a-22")).not.toHaveAttribute("aria-current", "location");
  await expect(latest).toHaveCount(0);
  await page.getByPlaceholder(/输入你的问题/).fill("继续完善这个方案");
  const shortLanded = transcript.evaluate(panel => new Promise<void>(resolve => {
    const onEnd = () => {
      if (!panel.textContent?.includes("继续完善这个方案") || panel.scrollHeight - panel.clientHeight - panel.scrollTop > 2) return;
      panel.removeEventListener("scrollend", onEnd);
      resolve();
    };
    panel.addEventListener("scrollend", onEnd);
  }));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
  await shortLanded;
  const shortMessage = transcript.getByText("继续完善这个方案", { exact: true });
  await expect(shortMessage).toBeInViewport({ ratio: 1 });
  const bottomGap = () => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop);
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "start", messageId: "live-answer" }, { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "正在继续整理方案。\n\n".repeat(15) },
  ]));
  await expect(anchor(page, "live-answer")).toBeVisible();
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await expect(mark(page, "live-answer")).toHaveCount(0);
  const latestQuestion = page.getByRole("button", { name: /定位提问 13：继续完善这个方案/ });
  await mark(page, "a-2").click(); await expectLocated(page, "a-2");
  await expect(latest).toHaveCount(0);
  const top = await page.locator(".chat-transcript").evaluate(panel => panel.scrollTop);
  const readingPosition = () => anchor(page, "a-2").evaluate(element => element.getBoundingClientRect().top - element.closest(".chat-transcript")!.getBoundingClientRect().top);
  const reading = await readingPosition();
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([{ type: "text-delta", id: "text", delta: "补充更多设计细节。\n\n".repeat(30) }]));
  await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
  expect(await page.locator(".chat-transcript").evaluate(panel => panel.scrollTop)).toBeCloseTo(top, 0);
  // The way back appearing must not push what is being read down the page.
  expect(await readingPosition()).toBeCloseTo(reading, 0);
  await expect(mark(page, "a-2")).toHaveAttribute("aria-current", "location");
  await page.getByRole("button", { name: "回到最新", exact: true }).click();
  await expect(latestQuestion).toHaveAttribute("aria-current", "location");
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "text-delta", id: "text", delta: "回到底部后继续跟随。\n\n".repeat(25) },
  ]));
  await expect(transcript).toContainText("回到底部后继续跟随。");
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
  ], true));
});

for (const overflows of [false, true]) {
  test(`sending stays in place when the ${overflows ? "long message starts" : "short message fits"} in the viewport`, async ({ page }) => {
    await panels(page);
    await page.setViewportSize({ width: 1120, height: 760 });
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
    const messages = history("a", 0, 2);
    messages[1].content = "之前的回复";
    await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: messages } }));
    await delayedReply(page);
    await page.goto("/chat");
    const transcript = page.getByTestId("message-list");
    const priorReply = anchor(page, "a-1");
    await expect(priorReply).toBeVisible();
    // Leave room at the bottom for the new message's opening while still
    // letting the waiting row or a tall message extend past the viewport.
    await priorReply.evaluate(row => {
      const panel = row.closest(".chat-transcript")!;
      row.style.minHeight = `${panel.getBoundingClientRect().bottom - row.getBoundingClientRect().top - 84}px`;
    });
    const scrollTop = () => transcript.evaluate(panel => panel.scrollTop);
    expect(await scrollTop()).toBe(0);
    const text = "一个视窗里的新消息";
    const message = overflows ? text + "\n\n" + "这一段超过视窗。\n\n".repeat(45) : text;
    await page.getByPlaceholder(/输入你的问题/).fill(message);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
    const row = transcript.locator('[data-message-role="user"]').last();
    await expect(row).toContainText(text);
    const geometry = await row.evaluate(element => {
      const panel = element.closest(".chat-transcript")!.getBoundingClientRect();
      const start = element.getBoundingClientRect().top;
      return { spaceBelowStart: panel.bottom - start, end: start + element.querySelector("article")!.offsetHeight - panel.bottom };
    });
    expect(geometry.spaceBelowStart).toBeGreaterThan(0);
    expect(geometry.spaceBelowStart).toBeLessThan(84);
    if (overflows) expect(geometry.end).toBeGreaterThan(500);
    else expect(geometry.end).toBeLessThanOrEqual(0);
    expect(await scrollTop()).toBe(0);
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    await expect(latest).toHaveCount(0);

    await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
      { type: "start", messageId: "reply-after-visible-send" }, { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "延迟回复。\n\n".repeat(30) },
      { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
    ], true));
    await expect(anchor(page, "reply-after-visible-send")).toContainText("延迟回复。");
    if (overflows) {
      await expect(latest).toBeVisible();
      expect(await scrollTop()).toBe(0);
    } else {
      await expect.poll(() => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop)).toBeLessThanOrEqual(2);
      await expect(latest).toHaveCount(0);
    }
  });
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`sending a long message holds its start through a delayed reply with motion set to ${reducedMotion}`, async ({ page }) => {
    await panels(page);
    await page.setViewportSize({ width: 1120, height: 760 });
    await page.emulateMedia({ reducedMotion });
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
    await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
    await delayedReply(page);
    await page.goto("/chat");
    await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
    const transcript = page.getByTestId("message-list");
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    const bottomGap = () => transcript.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop);
    await transcript.evaluate(panel => { panel.scrollTop -= 1000; });
    await expect(mark(page, "a-22")).not.toHaveAttribute("aria-current", "location");
    await expect(latest).toHaveCount(0);

    const ended = transcript.evaluate(panel => new Promise<number>(resolve => {
      const onEnd = () => {
        if (!panel.textContent?.includes("长消息开头")) return;
        panel.removeEventListener("scrollend", onEnd);
        resolve(panel.scrollTop);
      };
      panel.addEventListener("scrollend", onEnd);
    }));
    const requests = await transcript.evaluateHandle(panel => {
      const behaviors: (ScrollBehavior | undefined)[] = [];
      const scroll = panel.scrollTo.bind(panel);
      panel.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
        if (typeof options === "number") scroll(options, y ?? 0);
        else {
          behaviors.push(options?.behavior);
          scroll(options);
        }
      };
      return behaviors;
    });
    await page.getByPlaceholder(/输入你的问题/).fill("长消息开头\n\n" + "这一段需要完整保留。\n\n".repeat(45) + "长消息结尾");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
    const row = transcript.locator('[data-message-role="user"]').last();
    const offset = () => row.evaluate(node => node.getBoundingClientRect().top - node.closest(".chat-transcript")!.getBoundingClientRect().top);
    await expect.poll(offset).toBeCloseTo(20, 0);
    const landed = await ended;
    expect(await requests.jsonValue()).toEqual([reducedMotion === "reduce" ? "instant" : "smooth"]);
    await expect.poll(bottomGap).toBeGreaterThan(500);
    expect(await transcript.evaluate(panel => panel.scrollTop)).toBeCloseTo(landed, 0);
    await expect(latest).toHaveCount(0);
    await expect(anchor(page, "delayed-answer")).toHaveCount(0);

    await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
      { type: "start", messageId: "delayed-answer" }, { type: "text-start", id: "text" },
    ]));
    await expect(latest).toHaveCount(0);
    await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
      { type: "text-delta", id: "text", delta: "延迟到达的回复。\n\n".repeat(12) },
    ]));
    await expect(anchor(page, "delayed-answer")).toContainText("延迟到达的回复。");
    await expect(latest).toBeVisible();
    expect(await offset()).toBeCloseTo(20, 0);
    expect(await transcript.evaluate(panel => panel.scrollTop)).toBeCloseTo(landed, 0);

    await transcript.hover();
    await page.mouse.wheel(0, 10000);
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);
    await expect(latest).toHaveCount(0);
    await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
      { type: "text-delta", id: "text", delta: "手动滚到底后继续跟随。\n\n".repeat(25) },
      { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
    ], true));
    await expect(anchor(page, "delayed-answer")).toContainText("手动滚到底后继续跟随。");
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  });
}

test("a long send at the bottom reveals the first line even if its bubble starts in view", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await delayedReply(page);
  await page.goto("/chat");
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  const panel = page.getByTestId("message-list");
  const before = await panel.evaluate(node => ({ top: node.scrollTop, inset: node.scrollHeight - node.clientHeight - node.scrollTop }));
  expect(before.inset).toBeLessThanOrEqual(2);
  await page.getByPlaceholder(/输入你的问题/).fill("贴底发送的第一行\n\n" + "查看下面更长的请求。\n\n".repeat(38));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
  const firstLine = panel.getByText("贴底发送的第一行", { exact: true });
  await expect(firstLine).toBeInViewport({ ratio: 1 });
  const row = panel.locator('[data-message-role="user"]').last();
  await expect.poll(() => row.evaluate(node => node.getBoundingClientRect().top - node.closest(".chat-transcript")!.getBoundingClientRect().top)).toBeCloseTo(20, 0);
  const landed = await panel.evaluate(node => node.scrollTop);
  expect(landed).toBeGreaterThan(before.top);
  const latest = page.getByRole("button", { name: "回到最新", exact: true });
  await expect(latest).toHaveCount(0);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "start", messageId: "pinned-answer" }, { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "回复在消息下方。" },
    { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
  ], true));
  await expect(latest).toBeVisible();
  expect(await panel.evaluate(node => node.scrollTop)).toBeCloseTo(landed, 0);
  await expect(firstLine).toBeInViewport({ ratio: 1 });
});

test("returning to a growing reply moves smoothly and can be interrupted", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await delayedReply(page);
  await page.goto("/chat");
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  await page.getByPlaceholder(/输入你的问题/).fill("继续检查聊天滚动");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).navigationStream.started)).toBe(true);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "start", messageId: "growing-answer" }, { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "还在回复中。\n\n".repeat(28) },
  ]));
  await expect(anchor(page, "growing-answer")).toContainText("还在回复中。");
  const panel = page.getByTestId("message-list");
  const bottomGap = () => panel.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);

  const latest = page.getByRole("button", { name: "回到最新", exact: true });
  const moveToHistory = async () => {
    await mark(page, "a-2").click(); await expectLocated(page, "a-2");
    await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
      { type: "text-delta", id: "text", delta: "继续补充。\n\n".repeat(6) },
    ]));
    await expect(latest).toBeVisible();
  };
  await moveToHistory();
  const intermediate = await panel.evaluateHandle(node => {
    const start = node.scrollTop;
    const sample = { moved: false };
    const onScroll = () => {
      if (node.scrollTop <= start + 20 || node.scrollHeight - node.clientHeight - node.scrollTop <= 20) return;
      node.removeEventListener("scroll", onScroll);
      sample.moved = true;
      (window as unknown as StreamWindow).navigationStream.emit([
        { type: "text-delta", id: "text", delta: "滚动中到达的新内容。\n\n".repeat(45) },
      ]);
    };
    node.addEventListener("scroll", onScroll);
    return sample;
  });
  await latest.click();
  await expect.poll(async () => (await intermediate.jsonValue()).moved).toBe(true);
  await expect(anchor(page, "growing-answer")).toContainText("滚动中到达的新内容。");
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await expect(latest).toHaveCount(0);

  await moveToHistory();
  const moving = panel.evaluate(node => new Promise<void>(resolve => {
    const start = node.scrollTop;
    const onScroll = () => {
      if (node.scrollTop <= start + 20 || node.scrollHeight - node.clientHeight - node.scrollTop <= 20) return;
      node.removeEventListener("scroll", onScroll);
      resolve();
    };
    node.addEventListener("scroll", onScroll);
  }));
  await latest.press("Enter");
  await moving;
  await expect(panel).toBeFocused();
  await page.keyboard.press("Home");
  await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBe(0);
  await expect(latest).toBeVisible();

  await page.emulateMedia({ reducedMotion: "reduce" });
  const scrollRequests = await panel.evaluateHandle(node => {
    const scrollTo = node.scrollTo.bind(node);
    const behaviors: ScrollBehavior[] = [];
    node.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      if (typeof options === "number") scrollTo(options, y ?? 0);
      else {
        if (options?.behavior) behaviors.push(options.behavior);
        scrollTo(options);
      }
    };
    return behaviors;
  });
  await latest.click();
  expect((await scrollRequests.jsonValue())[0]).toBe("instant");
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "text-delta", id: "text", delta: "返回底部后继续跟随。\n\n".repeat(12) },
    { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
  ], true));
  await expect(anchor(page, "growing-answer")).toContainText("返回底部后继续跟随。");
  await expect.poll(bottomGap).toBeLessThanOrEqual(2);
});

for (const cpuRate of [1, 3]) test(`manually scrolling interrupts the send animation and keeps the resulting reading position${cpuRate > 1 ? " with CPU throttling" : ""}`, async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history() } }));
  await delayedReply(page);
  await page.goto("/chat");
  await expect(mark(page, "a-22")).toHaveAttribute("aria-current", "location");
  const transcript = page.getByTestId("message-list");
  await transcript.evaluate(panel => { panel.scrollTop = 0; });
  await expect(mark(page, "a-0")).toHaveAttribute("aria-current", "location");
  if (cpuRate > 1) {
    // A new compositor frame can land between the wheel gesture and its handler.
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
  }
  await page.getByPlaceholder(/输入你的问题/).fill("可打断的长消息\n\n" + "检查滚动是否已经停止。\n\n".repeat(45));
  const moving = transcript.evaluate(panel => new Promise<void>(resolve => {
    const onScroll = () => {
      if (panel.scrollTop <= 10 || !panel.textContent?.includes("可打断的长消息")) return;
      panel.removeEventListener("scroll", onScroll);
      resolve();
    };
    panel.addEventListener("scroll", onScroll);
  }));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await moving;
  await page.mouse.move(800, 220);
  await page.mouse.wheel(0, -10000);
  const scrollTop = () => transcript.evaluate(panel => panel.scrollTop);
  await expect.poll(scrollTop).toBe(0);
  const row = transcript.locator('[data-message-role="user"]').last();
  expect(await row.evaluate(node => node.getBoundingClientRect().top - node.closest(".chat-transcript")!.getBoundingClientRect().top)).toBeGreaterThan(600);
  await page.evaluate(() => (window as unknown as StreamWindow).navigationStream.emit([
    { type: "start", messageId: "interrupted-answer" }, { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "回复在下方。" },
    { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
  ], true));
  await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
  expect(await scrollTop()).toBe(0);
});

test("a long ruler keeps its compact left-aligned ticks inside the centered scrolling rail", async ({ page }) => {
  await panels(page);
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: history("a", 0, 72) } }));
  await page.goto("/chat");
  const marks = page.locator(".message-nav-marks");
  await expect(mark(page, "a-70")).toHaveAttribute("aria-current", "location");
  await expect(marks).toHaveAttribute("data-edges", "top");
  const measurements = await page.locator(".message-navigator").evaluate(node => {
    const tick = node.querySelector('[data-message-mark]:not([aria-current])')!;
    const line = tick.querySelector("span")!.getBoundingClientRect();
    const mark = tick.getBoundingClientRect();
    const box = node.getBoundingClientRect(), frame = node.parentElement!.getBoundingClientRect();
    return { inset: line.left - mark.left, tickHeight: mark.height, y: (box.top + box.bottom - frame.top - frame.bottom) / 2, height: box.height };
  });
  expect(measurements.inset).toBe(4);
  expect(measurements.tickHeight).toBe(9);
  expect(Math.abs(measurements.y)).toBeLessThan(1);
  expect(measurements.height).toBeLessThanOrEqual(224);
  await marks.hover();
  await page.mouse.wheel(0, -1000);
  await expect(marks).toHaveAttribute("data-edges", "bottom");
  await mark(page, "a-0").click();
  await expectLocated(page, "a-0");
});

test("deleting a located message updates the directory and short or empty conversations do not show a rail", async ({ page }) => {
  await panels(page); await page.setViewportSize({ width: 1440, height: 960 });
  let rows = history("a", 0, 2);
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [summary("a")] } }));
  await page.route("**/api/conversations/a/messages", route => route.fulfill({ json: { data: rows } }));
  await page.route("**/api/conversations/a/messages/*", route => {
    rows = rows.filter(row => !route.request().url().endsWith(`/${row.id}`));
    return route.fulfill({ json: { data: { deleted: true } } });
  });
  await page.goto("/chat");
  await expect(mark(page, "a-0")).toBeVisible();
  await mark(page, "a-0").click();
  await anchor(page, "a-0").getByRole("button", { name: "删除消息", exact: true }).click();
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(anchor(page, "a-0")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "当前对话定位" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("navigation", { name: "当前对话定位" })).toHaveCount(0);
  rows = []; await page.reload();
  await expect(page.getByRole("heading", { name: "今天，有什么想一起完成？", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "当前对话定位" })).toHaveCount(0);
});
