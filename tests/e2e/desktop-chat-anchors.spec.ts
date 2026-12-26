import { expect, test, type Page } from "@playwright/test";
import { browserApi } from "../helpers/browser-api";
import { controlledChatStream, type StreamWindow } from "../helpers/chat-stream";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";
import { chooseFromSlashMenu } from "../helpers/slash-menu";

const messages = Array.from({ length: 32 }, (_, index) => ({
  id: "row-" + index, clientMessageId: "row-" + index, role: index % 2 ? "assistant" : "user",
  content: "Reading history " + index + "\n" + "A line of text in the conversation. ".repeat(5),
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
}));

async function openChat(page: Page, origin: string, older: boolean) {
  const chat = await browserApi(page, "/api/conversations", "POST", { title: "阅读位置" });
  expect(chat.status).toBe(201);
  const id = chat.body.data.id;
  await page.route(`**/api/conversations/${id}/messages`, route => route.fulfill({
    json: { data: messages, pageInfo: { nextCursor: older ? "first" : null, hasMore: older } },
  }));
  await page.goto(origin + "/chat?conversationId=" + id);
  await expect(page.locator("[data-message-id]")).toHaveCount(messages.length);
  return page.getByTestId("message-list");
}

/** Watch a visible message without issuing another scroll after a send. */
async function readAt(page: Page, top?: number) {
  return page.getByTestId("message-list").evaluate(async (panel, y) => {
    if (y !== undefined) panel.scrollTop = y;
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const bounds = panel.getBoundingClientRect();
    const row = Array.from(panel.querySelectorAll<HTMLElement>("[data-message-id]")).find(el => {
      const box = el.getBoundingClientRect();
      return box.top >= bounds.top && box.top < bounds.bottom && (box.bottom <= bounds.bottom || box.height > bounds.height);
    })!;
    const initial = row.getBoundingClientRect().top - bounds.top;
    let frame = 0, drift = 0;
    const sample = () => {
      drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - panel.getBoundingClientRect().top - initial));
      frame = requestAnimationFrame(sample);
    };
    sample();
    Reflect.set(window, "stopReadingTrace", () => { cancelAnimationFrame(frame); return drift; });
    return { id: row.dataset.messageId!, scroll: panel.scrollTop };
  }, top);
}

async function assertReading(page: Page, anchor: Awaited<ReturnType<typeof readAt>>) {
  const drift = await page.locator(`[data-message-id="${anchor.id}"]`).evaluate(async row => {
    const marker = row.closest(".chat-transcript")!.querySelector("[data-compaction-marker]");
    if (marker) await Promise.all(marker.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    return Reflect.get(window, "stopReadingTrace")() as number;
  });
  expect(drift).toBeLessThanOrEqual(1);
}

for (const outcome of ["failure", "duplicates", "prepend"] as const) test(`desktop keeps the latest reading position across a delayed history ${outcome} @desktop`, async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await page.route("**/messages?cursor=first", async route => {
      await gate;
      const previous = messages.slice(0, 4).map(item => ({ ...item, id: "old-" + item.id, clientMessageId: "old-" + item.id }));
      return route.fulfill(outcome === "failure"
        ? { status: 503, json: { error: { message: "历史加载失败" } } }
        : { json: { data: outcome === "duplicates" ? [messages[0]] : [...previous, messages[0]], pageInfo: { nextCursor: "second", hasMore: true } } });
    });
    const panel = await openChat(page, server.origin, true);
    await panel.evaluate(node => { node.scrollTop = 0; });
    const loading = page.waitForRequest("**/messages?cursor=first");
    const older = panel.getByRole("button", { name: "加载更早消息" });
    await older.click();
    await loading;
    await expect(older).toBeDisabled();
    const anchor = await readAt(page, 460);
    expect(anchor.scroll).toBe(460);
    if (outcome === "prepend") {
      // Give the last row real image geometry during the same request. Its
      // growth is below the reader and must not enter the prepend offset.
      await panel.locator("[data-message-id]").last().evaluate(async row => {
        const image = new Image();
        image.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
        await image.decode();
        image.style.cssText = "display:block;width:120px;height:340px";
        row.appendChild(image);
      });
    }
    release();
    await expect(older).toBeEnabled();
    await expect(panel.locator("[data-message-id]")).toHaveCount(outcome === "prepend" ? 36 : 32);
    await assertReading(page, anchor);
    if (outcome !== "prepend") expect(await panel.evaluate(node => node.scrollTop)).toBe(anchor.scroll);
  } finally { release(); await session.close(); }
});

for (const interrupt of [null, "pointer", "wheel", "second scroll"] as const) test(`desktop holds the reading position when a summary arrives after a smooth send ${interrupt ? "is interrupted by a " + interrupt : "lands"} @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    await controlledChatStream(page);
    let compacted = false;
    await page.route("**/api/conversations/*/summary", route => route.fulfill({
      json: { data: compacted ? { coveredIds: ["row-1"], summary: "Earlier turns" } : null },
    }));
    const panel = await openChat(page, server.origin, false);
    await panel.evaluate(node => { node.scrollTop = 460; });
    await page.locator("textarea[data-chat-draft]").fill("长消息开头\n\n" + "这一段需要完整保留。\n\n".repeat(55));
    await panel.evaluate((node, interrupt) => {
      const type = interrupt ? "scroll" : "scrollend";
      node.addEventListener(type, function stop() {
        if (node.scrollTop <= 460 || !node.textContent?.includes("长消息开头")) return;
        node.removeEventListener(type, stop);
        if (interrupt === "pointer") node.dispatchEvent(new PointerEvent("pointerdown"));
        if (interrupt === "wheel") {
          const before = node.scrollTop;
          node.dispatchEvent(new WheelEvent("wheel", { deltaY: -36, cancelable: true }));
          node.setAttribute("data-wheel-distance", String(node.scrollTop - before));
        }
        if (interrupt === "second scroll") {
          // A control outside the transcript can scroll to a different message.
          node.addEventListener("scrollend", () => node.setAttribute("data-send-stopped", ""), { once: true });
          node.scrollTo({ top: 380, behavior: "instant" });
          return;
        }
        node.setAttribute("data-send-stopped", "");
      });
    }, interrupt);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(panel).toHaveAttribute("data-send-stopped", "");
    if (interrupt === "wheel") await expect(panel).toHaveAttribute("data-wheel-distance", "-36");
    if (interrupt === "second scroll") expect(await panel.evaluate(node => node.scrollTop)).toBe(380);
    const prompt = panel.locator('[data-message-role="user"]').last();
    if (interrupt) await expect(prompt).not.toBeInViewport();
    else await expect(prompt).toBeInViewport();
    const anchor = await readAt(page);
    const promptId = await prompt.getAttribute("data-message-id");
    if (!interrupt) expect(anchor.id).toBe(promptId);
    compacted = true;
    // This answer completed normally. An absent reason makes the client
    // recover from the saved history, which this fixture seeds only once.
    await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: "start", messageId: "after-send" }, { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "A late answer." },
      { type: "text-end", id: "text" }, { type: "finish", finishReason: "stop" },
    ], true));
    await expect(panel.locator("[data-compaction-marker]")).toHaveCount(1);
    await expect(panel.locator('[data-message-id="after-send"]')).toContainText("A late answer.");
    expect(await prompt.getAttribute("data-message-id")).toBe(promptId);
    await assertReading(page, anchor);
    // Once it has stopped, further wheel gestures belong to the browser.
    expect(await panel.evaluate(node => node.dispatchEvent(new WheelEvent("wheel", { deltaY: -36, cancelable: true })))).toBe(true);
  } finally { await session.close(); }
});

for (const reducedMotion of ["reduce", "no-preference"] as const) test(`desktop keeps a reader above the end when a summary appears earlier in the chat with ${reducedMotion} motion @desktop`, async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion });
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    let boundary: string | null = null;
    await page.route("**/api/conversations/*/summary", route => route.fulfill({
      json: { data: boundary ? { coveredIds: [boundary], summary: "Earlier turns" } : null },
    }));
    await page.route("**/api/tools/run", async route => {
      await gate;
      boundary = boundary === null ? "row-1" : boundary === "row-1" ? "row-17" : "row-25";
      await route.fulfill({ json: { data: { status: "compacted", freedTokens: 10 } } });
    });
    await openChat(page, server.origin, false);
    await chooseFromSlashMenu(page, "压缩上下文");
    const started = page.waitForRequest("**/api/tools/run");
    await page.getByRole("button", { name: "开始整理", exact: true }).click();
    await started;
    const anchor = await readAt(page, 1100);
    release();
    const marker = page.locator("[data-compaction-marker]");
    await expect(marker).toHaveCount(1);
    await expect(marker).not.toBeInViewport();
    await assertReading(page, anchor);
    // Moving the marker below the reader keeps the overall height unchanged.
    await chooseFromSlashMenu(page, "压缩上下文");
    const second = await readAt(page, anchor.scroll);
    await page.getByRole("button", { name: "开始整理", exact: true }).click();
    await expect(page.locator('[data-message-id="row-17"] + [data-compaction-marker]')).toHaveCount(1);
    await assertReading(page, second);
    // Part of the marker is visible. Opening it should hold its own header
    // still, but replacing it must preserve the message immediately below.
    const panel = page.getByTestId("message-list");
    const top = await marker.evaluate(node => {
      const list = node.closest(".chat-transcript")!;
      return list.scrollTop + node.getBoundingClientRect().top - list.getBoundingClientRect().top + 5;
    });
    await panel.evaluate((node, y) => { node.scrollTop = y; }, top);
    await expect(marker).toBeInViewport();
    await marker.locator("summary").evaluate(node => (node as HTMLElement).click());
    await expect(marker).toHaveAttribute("open", "");
    await expect(marker).not.toHaveAttribute("data-folding", /.+/);
    expect(Math.abs(await panel.evaluate(node => node.scrollTop) - top)).toBeLessThanOrEqual(1);
    await chooseFromSlashMenu(page, "压缩上下文");
    const third = await readAt(page);
    expect(third.id).toBe("row-18");
    await page.getByRole("button", { name: "开始整理", exact: true }).click();
    await expect(page.locator('[data-message-id="row-25"] + [data-compaction-marker]')).toHaveCount(1);
    await assertReading(page, third);
  } finally { release(); await session.close(); }
});
