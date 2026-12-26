import { expect, test, type Locator } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startDesktopWindow } from "../helpers/desktop-window";

const query = "searchtarget";

function seed(root: string, start: number, count: number) {
  const database = new DatabaseSync(join(root, "app.db"));
  try {
    database.exec("PRAGMA busy_timeout=5000; BEGIN");
    const add = database.prepare("INSERT INTO chats(id,title,lastMessageAt,updatedAt) VALUES(?,?,?,?)");
    const tag = database.prepare("INSERT INTO chat_tags(chatId,label) VALUES(?,?)");
    const now = Date.now();
    for (let i = start; i < count; i++) {
      const id = `filter-${i}`;
      add.run(id, i === 0 ? query : `Conversation ${i}`, now - i * 60_000, now);
      tag.run(id, i === 1 ? query : "other");
    }
    database.exec("COMMIT");
  } finally { database.close(); }
}

function distribution(samples: number[]) {
  samples.sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(q => Number(samples[Math.ceil(q * samples.length) - 1].toFixed(2)));
}

async function measure(input: Locator) {
  await input.focus();
  await input.evaluate(node => {
    const row = document.querySelector(".conversation-results article")!;
    const props = Object.keys(row).find(key => key.startsWith("__reactProps"));
    if (!props) throw new Error("Cannot observe React row updates in this build.");
    let previous: unknown;
    const state = { updates: 0, handlers: [] as number[], frames: [] as number[] };
    let start = 0;
    const capture = () => {
      previous = Reflect.get(row, props);
      const began = start = performance.now();
      requestAnimationFrame(() => state.frames.push(performance.now() - began));
    };
    const handled = () => {
      state.handlers.push(performance.now() - start);
      const current = Reflect.get(row, props);
      if (current !== previous) state.updates++;
    };
    node.addEventListener("input", capture, true);
    window.addEventListener("input", handled);
    Object.assign(node, { finish: async () => {
      node.removeEventListener("input", capture, true);
      window.removeEventListener("input", handled);
      const list = document.querySelector(".conversation-results")!;
      const observer = new MutationObserver(() => {
        if (list.getAttribute("aria-busy") !== "false" || list.querySelectorAll("article").length !== 1) return;
        observer.disconnect();
        Reflect.set(node, "filteredMs", performance.now() - start);
      });
      observer.observe(list, { childList: true, attributes: true, attributeFilter: ["aria-busy"] });
      await new Promise(resolve => requestAnimationFrame(resolve));
      return state;
    } });
  });
  await input.pressSequentially(query);
  const samples = await input.evaluate(node => Reflect.get(node, "finish")()) as { updates: number; handlers: number[]; frames: number[] };
  await expect(input).toHaveValue(query);
  expect(samples.frames).toHaveLength(query.length);
  expect(samples.handlers).toHaveLength(query.length);
  return { updates: samples.updates, handlersMs: distribution(samples.handlers), nextFrameMs: distribution(samples.frames) };
}

async function selectRow(rows: Locator) {
  const result = await rows.first().evaluate(async row => {
    const other = row.nextElementSibling!;
    const props = Object.keys(other).find(key => key.startsWith("__reactProps"));
    if (!props) throw new Error("Cannot observe React row updates in this build.");
    const previous = Reflect.get(other, props);
    const start = performance.now();
    row.querySelector("input")!.click();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { nextFrameMs: performance.now() - start, otherUpdated: previous !== Reflect.get(other, props) };
  });
  await expect(rows.first().getByRole("checkbox")).toBeChecked();
  expect(result.otherUpdated).toBe(false);
  return result.nextFrameMs;
}

test("typing in conversation filters leaves paged rows alone @perf", async ({}, info) => {
  const session = await startDesktopWindow("performance");
  try {
    const { page, server } = session;
    const results = [];
    const requests: URLSearchParams[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/conversations" && url.searchParams.has("state")) requests.push(url.searchParams);
    });
    let seeded = 0;
    for (const count of [20, 100, 200]) {
      seed(server.root, seeded, count);
      seeded = count;
      for (const field of ["search", "tag"]) {
        await page.goto(server.origin + "/conversations");
        const rows = page.locator(".conversation-results article");
        await expect(rows).toHaveCount(Math.min(30, count));
        for (let loaded = 30; loaded < count; loaded += 30) {
          await page.getByRole("button", { name: "加载更多会话" }).click();
          await expect(rows).toHaveCount(Math.min(loaded + 30, count));
        }
        const selectionMs = await selectRow(rows);
        if (count === 200 && field === "search") {
          const all = page.getByRole("checkbox", { name: "选择前 50 个已加载会话" });
          await all.click();
          await expect(rows.locator("input:checked")).toHaveCount(0);
          await all.check();
          await expect(rows.locator("input:checked")).toHaveCount(50);
          await expect(rows.nth(50).getByRole("checkbox")).toBeDisabled();
          await rows.first().getByRole("checkbox").uncheck();
          await rows.last().getByRole("checkbox").check();
          await expect(rows.locator("input:checked")).toHaveCount(50);
        }
        const input = page.locator(`#conversation-${field}`);
        const before = requests.length;
        const samples = await measure(input);
        const duringInput = requests.length - before;
        await expect(rows).toHaveCount(1);
        await expect(rows.first()).toHaveAttribute("aria-label", field === "search" ? query : "Conversation 1");
        const filteredMs = await input.evaluate(node => Reflect.get(node, "filteredMs"));
        expect(filteredMs).toBeGreaterThan(0);
        await expect(rows.first().getByRole("checkbox")).not.toBeChecked();
        await expect(page.getByRole("button", { name: "删除所选" })).toHaveCount(0);
        expect(requests.at(-1)?.get(field === "search" ? "q" : "tag")).toBe(query);
        results.push({ count, field, ...samples, requests: duringInput, selectionMs, filteredMs });
      }
    }
    await info.attach("conversation-filters.json", { body: JSON.stringify(results, null, 2), contentType: "application/json" });
    // Assert the amount of synchronous work, not a machine-specific latency.
    for (const result of results) {
      expect(result.updates, JSON.stringify(result)).toBe(0);
      expect(result.requests, JSON.stringify(result)).toBe(0);
    }
  } finally { await session.close(); }
});
