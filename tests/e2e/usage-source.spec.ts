import { expect, test, type Page } from "@playwright/test";

function usage(count: number, source = "chat") {
  return { data: {
    totals: { requests: count, inputTokens: null, outputTokens: count * 2, costUsd: count ? 0.05 : null, unknownCostRequests: count ? 1 : 0 },
    recent: Array.from({ length: count }, (_, i) => ({
      id: `${source}-${i}`, source, modelId: `${source}/model-${i}`, modelProvider: "fixture", mode: "chat",
      status: "success", inputTokens: null, outputTokens: 2, costUsd: 0, costSource: "provider",
      durationMs: 10, createdAt: "2026-10-16T18:00:00Z",
    })),
  } };
}

// Deliberately deliver late responses even if the client has requested cancellation.
async function openUsage(page: Page) {
  const requests: { source: string; respond: (result: unknown) => void }[] = [];
  await page.exposeFunction("readUsage", (source: string) => new Promise(resolve => {
    requests.push({ source, respond: resolve });
  }));
  await page.addInitScript(() => {
    const original = window.fetch;
    const controls = window as unknown as { readUsage(source: string): Promise<{ error?: unknown }> };
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname !== "/api/usage") return original(input, init);
      const body = await controls.readUsage(url.searchParams.get("source") ?? "all");
      return Response.json(body, { status: body.error ? 503 : 200 });
    };
  });
  await page.goto("/chat?settings=usage");
  async function request(index: number, source: string) {
    await expect.poll(() => requests[index]?.source).toBe(source);
    return requests[index].respond;
  }
  const panel = page.locator("#model-usage");
  const metrics = panel.locator(".stat-grid dd");
  const drawer = page.getByRole("dialog", { name: "模型调用明细" });
  const list = drawer.getByRole("region", { name: "调用明细列表" });
  const select = async (name: string) => {
    await drawer.getByRole("combobox", { name: "明细调用来源" }).click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  return { request, panel, metrics, drawer, list, select };
}

test("memory extraction and topic sorting have separate usage filters and detail labels", async ({ page }) => {
  const { request, metrics, list, select } = await openUsage(page);
  (await request(0, "all"))(usage(3));
  await expect(metrics.first()).toHaveText("3 次");
  await page.getByRole("button", { name: "查看调用明细" }).click();
  for (const [i, label, source] of [[1, "记忆提取", "memory-extraction"], [2, "记忆主题整理", "memory-topics"]] as const) {
    await select(label);
    (await request(i, source))(usage(i, source));
    await expect(metrics.first()).toHaveText(`${i} 次`);
    await expect(list.getByRole("listitem")).toHaveCount(i);
    await expect(list.getByRole("listitem").first()).toContainText(`chat · ${label}`);
  }
});

test("first usage read and a failed read never masquerade as zero calls", async ({ page }) => {
  const { request, panel, metrics } = await openUsage(page);
  const finish = await request(0, "all");
  const placeholders = Array(5).fill("—");
  await expect(metrics).toHaveText(placeholders);
  await expect(panel.locator(".stat-grid")).toHaveAttribute("aria-busy", "true");
  finish({ error: { message: "离线" } });
  await expect(panel.getByRole("alert")).toContainText("无法读取全部来源的用量");
  await expect(metrics).toHaveText(placeholders);
  await panel.getByRole("button", { name: "重试" }).click();
  (await request(1, "all"))(usage(0));
  await expect(metrics).toHaveText(["0 次", "未知 Token", "0 Token", "未知", "0 次"]);
  await expect(panel.locator(".stat-grid")).toHaveAttribute("aria-busy", "false");
});

test("usage stays attributed and keeps its position across pending, failed and superseded filters", async ({ page }) => {
  const { request, panel, metrics, drawer, list, select } = await openUsage(page);
  (await request(0, "all"))(usage(24));
  const initial = ["24 次", "未知 Token", "48 Token", "$0.050000", "1 次"];
  await expect(metrics).toHaveText(initial);
  await page.getByRole("button", { name: "查看调用明细" }).click();
  const items = list.getByRole("listitem");
  await expect(items).toHaveCount(8);
  await list.evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
  await expect(items).toHaveCount(16);
  const scroll = await list.evaluate(node => node.scrollTop);
  expect(scroll).toBeGreaterThan(0);
  const unchanged = async () => {
    await expect(items).toHaveCount(16);
    await expect(list).toHaveJSProperty("scrollTop", scroll);
    await expect(items.first()).toContainText("chat/model-0");
  };

  await select("历史摘要");
  const fail = await request(1, "summary");
  await expect(list).toHaveAttribute("aria-busy", "true");
  for (const scope of [panel, drawer]) await expect(scope).toContainText("当前显示 · 全部来源");
  await expect(metrics).toHaveText(initial);
  await unchanged();
  fail({ error: { message: "离线" } });
  await expect(drawer.getByRole("alert")).toContainText("无法读取历史摘要的用量");
  await expect(drawer).toContainText("当前显示 · 全部来源");
  await expect(metrics).toHaveText(initial);
  await unchanged();

  await drawer.getByRole("button", { name: "重试" }).click();
  const late = await request(2, "summary");
  await select("全部来源");
  (await request(3, "all"))(usage(25));
  await expect(metrics.first()).toHaveText("25 次");
  late(usage(2, "summary"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const refresh = await request(4, "all");
  await expect(list).toHaveAttribute("aria-busy", "true");
  await expect(metrics.first()).toHaveText("25 次");
  await unchanged();
  refresh(usage(26));
  await expect(metrics.first()).toHaveText("26 次");
  await unchanged();

  await select("历史摘要");
  (await request(5, "summary"))(usage(17, "summary"));
  await expect(metrics).toHaveText(["17 次", "未知 Token", "34 Token", "$0.050000", "1 次"]);
  await expect(items).toHaveCount(8);
  await expect(items.first()).toContainText("summary/model-0");
  await expect(list).toHaveJSProperty("scrollTop", 0);
  await expect(drawer).not.toContainText("当前显示 · 全部来源");
});
