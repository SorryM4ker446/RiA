import { test as base, expect, type Page } from "@playwright/test";
import { wordHighlights } from "../helpers/word-fades";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspaceForSeeding } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { browserApi, browserData } from "../helpers/browser-api";
import { openRecentConversations } from "../helpers/conversations";

/**
 * The performance baseline: how long everyday interactions take on this
 * machine, and how much main-thread blocking they cause. Run on demand with
 * `npm run test:perf`; the numbers are printed and attached to the report so
 * they can be compared before and after a change. Only gross failures fail.
 */
const paragraph = (index: number) => `第 ${index + 1} 段：先把最要紧的放在前面，再按截止时间排好顺序。Keep the **main action** easy to find, and let details unfold on demand. 每一项都写了预计用时，方便安排日程。`;
const answer = ["## 计划", ...Array.from({ length: 24 }, (_, index) => index % 6 === 5 ? `- 要点一：${paragraph(index)}\n- 要点二：保持层级清楚。` : paragraph(index))].join("\n\n");
const [first, second, ...rest] = answer.match(/[\s\S]{1,4}/g)!;
const pace = [first, second, ...rest] satisfies [string, string, ...string[]];

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true, gatedReplies: { pace } });
    try { await runTest(app); } finally { await app.close(); }
  },
});
test.use({ viewport: { width: 1280, height: 800 } });

async function longConversation(page: Page, title: string, count: number) {
  const chat = (await browserApi(page, "/api/conversations", "POST", { title })).body.data;
  for (let index = 0; index < count; index++) {
    const content = index % 2
      ? `## ${title} 第 ${index} 段\n\n${"这是一段用于测量渲染的回答内容，包含**强调**、\`代码\`和列表。".repeat(4)}\n\n- 第一点\n- 第二点\n\n\`\`\`ts\nconst value = ${index};\n\`\`\``
      : `${title} 的第 ${index} 个问题？`;
    const saved = await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", { role: index % 2 ? "assistant" : "user", content, status: "success" });
    expect(saved.status).toBe(201);
  }
  return chat.id as string;
}

/** Starts counting main-thread tasks over 50ms; returns a reader of their total and longest. */
async function watchLongTasks(page: Page) {
  await page.evaluate(() => {
    const state = { total: 0, longest: 0, count: 0 };
    (window as unknown as { longTasks: typeof state }).longTasks = state;
    new PerformanceObserver(list => { for (const entry of list.getEntries()) { state.total += entry.duration; state.longest = Math.max(state.longest, entry.duration); state.count++; } }).observe({ type: "longtask" });
  });
  return () => page.evaluate(() => ({ ...(window as unknown as { longTasks: { total: number; longest: number; count: number } }).longTasks }));
}

test("everyday interactions on long conversations @perf", async ({ page, app }, info) => {
  test.setTimeout(600_000);
  await openWorkspaceForSeeding(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const firstId = await longConversation(page, "长会话甲", 300);
  await longConversation(page, "长会话乙", 300);
  const results: Record<string, unknown> = {};

  // Opening chat on a 300-message conversation, from navigation to its last message on screen.
  await page.goto(`${app.origin}/tasks`);
  const longTasks = await watchLongTasks(page);
  let started = Date.now();
  await page.getByRole("navigation", { name: "工作区导航" }).getByRole("link", { name: "聊天", exact: true }).click();
  await expect(page.getByText("长会话乙 第 299 段", { exact: true })).toBeVisible({ timeout: 60_000 });
  results.openLongConversationMs = Date.now() - started;
  results.openLongTasks = await longTasks();

  // Switching to the other long conversation.
  const sidebar = await openRecentConversations(page);
  started = Date.now();
  await sidebar.getByRole("button", { name: /^长会话甲/ }).click();
  await expect(page.getByText("长会话甲 第 299 段", { exact: true })).toBeVisible({ timeout: 60_000 });
  results.switchLongConversationMs = Date.now() - started;

  // Send real input through Chromium. Assigning area.value directly can
  // update React's value tracker and skip the application's change handler.
  const composer = page.getByPlaceholder(/输入你的问题/);
  await composer.click();
  await composer.evaluate(node => {
    const samples: number[] = [];
    const sample = () => {
      const start = performance.now();
      requestAnimationFrame(() => samples.push(performance.now() - start));
    };
    node.addEventListener("input", sample, true);
    Object.assign(node, { finishSampling: () => { node.removeEventListener("input", sample, true); return samples; } });
  });
  for (let index = 0; index < 40; index++) {
    await page.keyboard.insertText("字");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  }
  const latencies = await composer.evaluate(node => {
    const samples = (node as HTMLElement & { finishSampling(): number[] }).finishSampling();
    samples.sort((a, b) => a - b);
    return { count: samples.length, median: samples[Math.ceil(samples.length / 2) - 1],
      p95: samples[Math.ceil(samples.length * 0.95) - 1], max: samples.at(-1), over50: samples.filter(ms => ms > 50).length };
  });
  expect(latencies.count).toBe(40);
  await expect(composer).toHaveValue("字".repeat(40));
  await expect.poll(() => page.evaluate(id => JSON.parse(localStorage.getItem("ria.chat.draft." + id) ?? "{}").text, firstId)).toBe("字".repeat(40));
  results.typingFrameMs = latencies;

  // Opening the command palette.
  started = Date.now();
  await page.keyboard.press("Control+K");
  await expect(page.getByRole("combobox", { name: "命令面板" })).toBeVisible();
  results.openPaletteMs = Date.now() - started;
  await page.keyboard.press("Escape");

  console.log(`Performance baseline: ${JSON.stringify(results, null, 2)}`);
  await info.attach("performance.json", { body: JSON.stringify(results, null, 2), contentType: "application/json" });
  // Only a gross regression fails; the numbers are for comparison.
  expect(results.openLongConversationMs as number).toBeLessThan(30_000);
});

test("a long answer streams with its words fading in, on a slowed processor @perf", async ({ page, app }, info) => {
  test.setTimeout(600_000);
  await openWorkspaceForSeeding(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const cdp = await page.context().newCDPSession(page);
  const results: Record<string, unknown> = { characters: answer.length };
  for (const motion of ["fading", "reduced"] as const) {
    await page.emulateMedia({ reducedMotion: motion === "reduced" ? "reduce" : "no-preference" });
    const title = `流式 ${motion}`;
    const created = await browserApi(page, "/api/conversations", "POST", { title });
    expect(created.status).toBe(201);
    await page.goto(`${app.origin}/chat?conversationId=${encodeURIComponent(created.body.data.id)}`);
    await expect(page.locator(".sidebar-chat-row[data-active] .sidebar-chat-title")).toHaveText(title);
    const composer = page.getByPlaceholder(/输入你的问题/);
    await composer.fill("给我一份计划 OFFLINE_STREAM_GATE_pace");
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const longTasks = await watchLongTasks(page);
    // Frame callbacks are an approximation. Also verify that the two runs
    // actually exercise different motion paths before the final text settles.
    const tracker = await page.evaluateHandle(() => {
      const state = { frames: 0, over50: 0, longest: 0, peakWords: 0, running: true };
      const messages = document.getElementsByClassName("markdown-message");
      const intervals: number[] = [];
      let writing = false;
      let last = performance.now();
      const tick = (now: number) => {
        if (!state.running) return;
        const gap = now - last;
        last = now;
        const active = !!messages[messages.length - 1]?.hasAttribute("data-streaming");
        if (writing && active) intervals.push(gap);
        writing = active;
        state.frames++;
        if (gap > 50) state.over50++;
        state.longest = Math.max(state.longest, gap);
        let words = 0;
        for (const [name, ranges] of CSS.highlights) if (name.startsWith("ria-word-")) words += ranges.size;
        state.peakWords = Math.max(state.peakWords, words);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return { state, intervals };
    });
    const started = Date.now();
    await composer.press("Enter");
    // Only start the cadence once the service's first four characters
    // are visible. A timer on the throttled page would slow the provider
    // itself whenever rendering gets busy.
    await expect(page.locator(".markdown-message h2")).toHaveText("计");
    const startFeed = performance.now();
    for (let index = 1; index < pace.length; index++) {
      const wait = startFeed + index * 16 - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      app.releaseProvider("pace");
    }
    const feedMs = Math.round(performance.now() - startFeed);
    await expect(page.getByText(/第 24 段：/)).toBeVisible({ timeout: 120_000 });
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible({ timeout: 120_000 });
    const elapsedMs = Date.now() - started;
    const frames = await tracker.evaluate(({ state, intervals }) => {
      state.running = false;
      intervals.sort((a, b) => a - b);
      return {
        frames: state.frames, over50: state.over50, longest: Math.round(state.longest), peakWords: state.peakWords,
        streamingP95: intervals[Math.ceil(intervals.length * 0.95) - 1], streamingMax: intervals.at(-1),
      };
    });
    await tracker.dispose();
    results[motion] = { elapsedMs, feedMs, frames, longTasks: await longTasks() };
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    expect(frames.streamingP95).toBeGreaterThan(0);
    if (motion === "fading") expect(frames.peakWords).toBeGreaterThan(0);
    expect(frames.peakWords).toBeLessThanOrEqual(motion === "reduced" ? 0 : 20);
    await expect(page.locator(".markdown-message span[data-block], .markdown-message[data-streaming]")).toHaveCount(0);
    expect(await page.evaluate(wordHighlights)).toEqual([]);
    const items = page.locator(".markdown-message li");
    await expect(items).toHaveCount(8);
    await expect(items.last()).toHaveText("要点二：保持层级清楚。");
    const messages = await browserData(page, `/api/conversations/${created.body.data.id}/messages`);
    expect(decodePersistedAssistantToolMessage(messages.at(-1)?.content)?.text).toBe(answer);
  }
  console.log(`Streaming baseline: ${JSON.stringify(results, null, 2)}`);
  await info.attach("streaming.json", { body: JSON.stringify(results, null, 2), contentType: "application/json" });
  // Only a gross regression fails: no single frame may freeze the page for a second.
  for (const motion of ["fading", "reduced"]) expect((results[motion] as { frames: { longest: number } }).frames.longest).toBeLessThan(1000);
});
