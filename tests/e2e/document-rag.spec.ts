import { test as base, expect, type Page } from "@playwright/test";
import { expectImportClosed, openDocumentImport, previewImportButton } from "../helpers/knowledge";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { openExecutionDetails } from "../helpers/execution-records";
import { acceptConfirm } from "../helpers/confirm";
import { closeSettings, openSettings, settingsDialog } from "../helpers/settings";
import { chooseOption } from "../helpers/select";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});
async function upload(page: Page, filename: string, text: string, collection: string) {
  await openDocumentImport(page);
  await page.getByLabel("所属主题（可选）").fill(collection);
  await page.getByLabel("选择知识文档").setInputFiles({ name: filename, mimeType: "text/markdown", buffer: Buffer.from(text) });
  const response = page.waitForResponse(response => response.url().endsWith("/api/documents") && response.request().method() === "POST");
  await previewImportButton(page).click();
  await page.getByRole("button", { name: "确认保存文档", exact: true }).click();
  const result = await response; expect(result.ok(), await result.text()).toBe(true);
  await expectImportClosed(page);
  return (await result.json()).data.document;
}
const embedded = (app: { readRows: (sql: string, ...args: unknown[]) => unknown[] }, documentId: string) => (app.readRows("SELECT count(*) AS count FROM document_chunks WHERE documentId=? AND vector IS NOT NULL", documentId)[0] as { count: number }).count;

const embeddingTarget = { providerId: "gateway-10000000-0000-4000-8000-000000000001", modelId: "studio-embed" };
const embeddingDocument = (dimensionMismatch: number) => ({
  id: "index-guide", filename: "索引指南.md", characterCount: 120, indexedAt: "2026-01-01T00:00:00Z", _count: { chunks: 2 },
  semantic: { modelRef: embeddingTarget, total: 2, indexed: 2 - dimensionMismatch, dimensionMismatch },
});

// The settings overlay saves against the real offline library. Only the
// document snapshots and the slow batch are controlled by these scenarios.
async function initialEmbedding(page: Page, origin: string) {
  await openWorkspace(page, origin);
  const model = { providerId: "openrouter", modelId: "openai/text-embedding-3-small" };
  await configureOfflineModels(page, { embedding: model.modelId });
  let current: typeof model | null = model;
  await page.route("**/api/models", async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    if (response.ok()) current = (await response.json()).data.embedding;
    return route.fulfill({ response });
  });
  return () => current;
}

async function disableEmbedding(page: Page) {
  const dialog = settingsDialog(page);
  const selection = dialog.getByRole("combobox", { name: "嵌入模型", exact: true });
  await expect(selection).toContainText("Embedding Offline");
  await chooseOption(selection, "不使用（只按关键词查找）");
  const refreshed = page.waitForResponse("**/api/documents");
  await dialog.getByRole("button", { name: "保存模型偏好", exact: true }).click();
  await (await refreshed).finished();
  await closeSettings(page);
}

test("saving embedding preferences retires the old width warning even when an earlier document read arrives late", async ({ page, app }) => {
  const current = await initialEmbedding(page, app.origin);
  // Simulate a response which can no longer be cancelled in the transport.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (url, init) => url === "/api/documents" && !init?.method
      ? fetch(url, { ...init, signal: undefined }) : fetch(url, init);
  });
  let release!: () => void, hold = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/documents", async route => {
    const modelRef = current();
    const document = embeddingDocument(modelRef ? 2 : 0);
    if (hold && modelRef) await gate;
    return route.fulfill({ json: {
      data: [{ ...document, semantic: { ...document.semantic, modelRef } }],
      ...(modelRef && { embeddingChange: { ...modelRef, revision: "old", dimensions: 8193, entries: 0, documents: 1 } }),
    } });
  });
  await page.goto(app.origin + "/knowledge?view=documents");
  const warning = page.getByRole("alert").filter({ hasText: "文档索引最多支持 8192 维" });
  await expect(warning).toBeVisible();
  const query = page.getByRole("textbox", { name: "检索文档", exact: true });
  await query.fill("保留未提交的查询");
  await warning.getByRole("link", { name: "打开模型设置" }).click();
  const requested = page.waitForRequest("**/api/documents");
  hold = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const old = await requested;
  const late = page.waitForResponse(response => response.request() === old);
  try {
    await disableEmbedding(page);
    expect(current()).toBeNull();
    await expect(warning).toHaveCount(0);
  } finally { release(); }
  await (await late).finished();
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  await expect(page.getByRole("button", { name: "批量构建或继续", exact: true })).toBeDisabled();
  await expect(warning).toHaveCount(0);
  await expect(query).toHaveValue("保留未提交的查询");
  await expect(page.getByText("索引指南.md", { exact: true })).toBeVisible();
});

test("switching away from the embedding model cancels the old batch and no follow-up is sent", async ({ page, app }) => {
  const current = await initialEmbedding(page, app.origin);
  const writes: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/documents", route => route.fulfill({ json: { data: [{
    ...embeddingDocument(0), contentHash: "a".repeat(64), semantic: { modelRef: current(), indexed: 0, total: 2 },
  }] } }));
  await page.route("**/api/documents/index-guide/embeddings", async route => {
    writes.push(route.request().postDataJSON().modelRef);
    await gate;
    return route.fulfill({ json: { data: { indexed: 1, total: 2, remaining: 1 } } });
  });
  await page.goto(app.origin + "/knowledge?view=documents");
  const maintenance = page.getByTestId("index-maintenance");
  await maintenance.locator(":scope > summary").click();
  const start = maintenance.getByRole("button", { name: "批量构建或继续", exact: true });
  await start.click();
  const batch = page.waitForRequest("**/api/documents/index-guide/embeddings");
  await acceptConfirm(page, "可能产生费用");
  const sent = await batch;
  const aborted = page.waitForEvent("requestfailed", request => request === sent);
  try {
    await openSettings(page, "模型");
    await disableEmbedding(page);
    await aborted;
  } finally { release(); }
  await expect(start).toBeDisabled();
  await expect(maintenance).not.toContainText("索引指南.md");
  await expect(page.getByRole("textbox", { name: "检索文档", exact: true })).toBeEnabled();
  expect(writes).toEqual([{ providerId: "openrouter", modelId: "openai/text-embedding-3-small" }]);
});

test("an embedding width change discovered by search needs explicit confirmation against the latest revision", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  let changed = false;
  let target = { ...embeddingTarget, dimensions: 8192, revision: "first" };
  const requests: unknown[] = [];
  await page.route("**/api/documents", route => route.fulfill({ json: {
    data: [embeddingDocument(changed ? 2 : 0)],
    ...(changed && { embeddingChange: { ...target, providerName: "Studio", documents: 1, entries: 3 } }),
  } }));
  await page.route("**/api/documents/search", route => {
    changed = route.request().postDataJSON().query === "changed";
    // An ordinary retrieval failure can also have invalid stored vectors.
    return route.fulfill({ json: { data: [], diagnostics: { semantic: "failed", invalidVectors: 2 } } });
  });
  await page.route("**/api/documents/embeddings/rebuild", route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      target = { ...target, dimensions: 1024, revision: "second" };
      return route.fulfill({ status: 409, json: { error: { message: "expired" } } });
    }
    changed = false;
    return route.fulfill({ json: { scheduled: true } });
  });
  await page.goto(app.origin + "/knowledge?view=documents");
  const row = page.getByRole("listitem").filter({ hasText: "索引指南.md" });
  await expect(row.getByText("就绪", { exact: true })).toBeVisible();
  const search = page.getByRole("textbox", { name: "检索文档", exact: true });
  const rebuild = page.getByRole("button", { name: "重建语义索引", exact: true });
  await search.fill("unavailable");
  await search.press("Enter");
  await expect(search).toBeEnabled();
  await expect(rebuild).toHaveCount(0);
  await search.fill("changed");
  await search.press("Enter");
  await expect(row.getByText("需重建", { exact: true })).toBeVisible();
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  await expect(page.getByRole("button", { name: "批量构建或继续", exact: true })).toBeDisabled();
  await rebuild.click();
  const dialog = page.getByRole("alertdialog");
  for (const text of ["Studio", embeddingTarget.providerId, "studio-embed", "8192 维", "1 份文档和 3 条记忆", "可能产生费用"]) {
    await expect(dialog).toContainText(text);
  }
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  expect(requests).toEqual([]);
  await rebuild.click();
  await acceptConfirm(page, "8192 维");
  await expect(page.getByText(/本次重建未启动/)).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "1024 维" })).toBeVisible();
  expect(requests).toEqual([{ ...embeddingTarget, dimensions: 8192, revision: "first" }]);
  await rebuild.click();
  await acceptConfirm(page, "1024 维");
  await expect(rebuild).toHaveCount(0);
  await expect(row.getByText("就绪", { exact: true })).toBeVisible();
  expect(requests).toEqual([{ ...embeddingTarget, dimensions: 8192, revision: "first" }, target]);
});

test("the overview and entries show an embedding change even without documents, and an oversized document vector requires another model", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  let changed = false, withDocuments = false;
  const target = { ...embeddingTarget, providerName: "Studio", dimensions: 8193, entries: 2, revision: "new" };
  await page.route("**/api/documents", route => route.fulfill({ json: {
    data: withDocuments ? [embeddingDocument(2)] : [],
    ...(changed && { embeddingChange: { ...target, documents: withDocuments ? 1 : 0 } }),
  } }));
  await page.route("**/api/documents/search", route => {
    changed = true;
    return route.fulfill({ json: { data: [], diagnostics: { semantic: "failed" } } });
  });
  await page.goto(app.origin + "/knowledge");
  const search = page.getByRole("textbox", { name: "搜索知识库" });
  await search.fill("memory");
  await search.press("Enter");
  const action = page.getByRole("button", { name: "重建语义索引", exact: true });
  await expect(action).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "0 份文档和 2 条记忆" })).toBeVisible();
  await page.goto(app.origin + "/knowledge?view=entries");
  await action.click();
  await expect(page.getByRole("alertdialog")).toContainText("8193 维");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toBeHidden();
  withDocuments = true;
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: "文档索引最多支持 8192 维" })).toBeVisible();
  await expect(action).toHaveCount(0);
  await expect(page.getByRole("link", { name: "打开模型设置" })).toBeVisible();
});

// Building by hand lives in the library's search settings, for what is still pending.
async function build(page: Page) {
  const response = page.waitForResponse(response => response.url().endsWith("/embeddings"));
  await page.getByRole("button", { name: "批量构建或继续", exact: true }).click(); await acceptConfirm(page, "可能产生费用");
  const result = await response; expect(result.ok(), await result.text()).toBe(true);
  const progress = (await result.json()).data;
  expect(progress.remaining).toBe(0);
  await expect(page.getByRole("button", { name: "批量构建或继续", exact: true })).toBeDisabled();
  return progress;
}

test("semantic indexing delivers evidence to chat, marks actual citations and survives a service restart", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", embedding: "openai/text-embedding-3-small" });
  await page.goto(`${app.origin}/knowledge?view=documents`);
  const finance = await upload(page, "差旅规程.md", "# 差旅规程\n\n公务出行的开支需要保留税务票据，回程后的十个工作日内提交费用核销申请。\n\n## 逾期\n\n超过期限需要主管提供书面说明。\n\n## 遗失票据\n\n遗失票据必须提供替代证明，不能直接申报。", "财务");
  await upload(page, "医疗服务.md", "医院接诊需要预约，非急诊的医疗服务开放时间为八点至十七点。", "医疗");
  // Choosing the model was the consent: the index builds after import, with nothing to click.
  await expect.poll(() => embedded(app, finance.id)).toBe(finance._count.chunks);
  expect(app.readRows("SELECT id FROM model_requests WHERE mode='embedding'").length).toBeGreaterThan(0);
  const progress = { total: finance._count.chunks };
  expect(app.readRows("SELECT embeddingModelId,embeddingContextHash FROM document_chunks WHERE documentId=? AND vector IS NOT NULL", finance.id)).toHaveLength(progress.total);
  await page.reload();
  const charged = app.readRows("SELECT id FROM model_requests WHERE mode='embedding'").length;
  // The row says it in plain words; with nothing pending there is nothing to build by hand.
  await expect(page.getByRole("listitem").filter({ hasText: "差旅规程.md" }).getByText("就绪", { exact: true })).toBeVisible();
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  await expect(page.getByRole("button", { name: "批量构建或继续", exact: true })).toBeDisabled();
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  expect(app.readRows("SELECT id FROM model_requests WHERE mode='embedding'")).toHaveLength(charged);
  await page.getByLabel("检索文档", { exact: true }).fill("出门办事的钱怎样领回来");
  await page.getByLabel("检索的主题").click(); await page.getByRole("option", { name: "财务", exact: true }).click();
  await page.getByRole("textbox", { name: "检索文档", exact: true }).press("Enter");
  const evidence = page.locator("details").filter({ hasText: "文档参考" }).last();
  await expect(evidence).toContainText("十个工作日"); await expect(evidence).toContainText("书面说明");
  await expect(evidence).not.toContainText("医疗服务.md");
  // The citation says where the excerpt is from; how it was found is in the search settings.
  await expect(evidence).not.toContainText("语义检索");
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  await expect(page.getByRole("region", { name: "最近一次搜索", exact: true })).toContainText("混合检索已运行");
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  const dir = join(tmpdir(), "ria-document-rag-qa"); await mkdir(dir, { recursive: true });
  await evidence.screenshot({ path: join(dir, "desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await evidence.screenshot({ path: join(dir, "mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.origin}/chat`);
  await expect(page.getByRole("checkbox", { name: "仅手动", exact: true })).toHaveCount(0);
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_SEARCH_KNOWLEDGE QUERY=出门办事的钱怎样领回来");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const article = page.locator("article").last();
  await expect(article).toContainText("逾期需要主管提供书面说明");
  await expect(article).not.toContainText("检索诊断");
  const details = await openExecutionDetails(page);
  await expect(details.getByText("回答已引用此片段（仍需核对内容）", { exact: true })).toHaveCount(2);
  const uncited = details.getByText("检索参考 · 未检测到行内引用链接", { exact: true });
  await expect(uncited).toHaveCount(1);
  expect(JSON.stringify(app.providerCalls.filter(call => call.stream).at(-1)?.messages)).toContain("十个工作日");
  expect(JSON.stringify(app.providerCalls.filter(call => call.stream).at(-1)?.messages)).not.toContain("医院接诊");
  // Citations are visible during streaming. A restart at that point would
  // interrupt the turn before its answer and execution record commit together.
  const [chat] = await browserData(page, "/api/conversations");
  await expect.poll(() => app.readRows(
    `SELECT r.status AS runStatus, m.status AS answerStatus FROM agent_runs r
     JOIN messages m ON m.chatId = r.chatId AND m.role = 'assistant' WHERE r.chatId = ?`, chat.id,
  )).toEqual([{ runStatus: "succeeded", answerStatus: "success" }]);
  await app.restart(); await page.reload();
  await openExecutionDetails(page);
  await expect(details.getByText("回答已引用此片段（仍需核对内容）", { exact: true })).toHaveCount(2);
  await expect(uncited).toHaveCount(1);
  const summaries = await browserData(page, "/api/documents");
  expect(summaries.find(doc => doc.id === finance.id).semantic.indexed).toBe(progress.total);
  const settings = (await browserApi(page, "/api/models")).body.data;
  settings.embedding = null;
  expect((await browserApi(page, "/api/models", "PUT", settings)).status).toBe(200);
  expect((await browserData(page, "/api/documents")).find(doc => doc.id === finance.id).semantic.indexed).toBe(0);
  expect((await browserApi(page, "/api/documents/search", "POST", { query: "出门办事的钱怎样领回来" })).body.data).toEqual([]);
  expect(errors).toEqual([]);
});

test("a failed later indexing batch exposes saved progress and resumes without charging completed chunks", { tag: "@integration" }, async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { embedding: "openai/text-embedding-3-small" });
  await page.goto(`${app.origin}/knowledge?view=documents`);
  // Each clause is long enough to be a chunk of its own, and the second batch fails once.
  const doc = await upload(page, "费用规程.md", Array.from({ length: 40 }, (_, i) => `费用核销条款 ${i}：公务出行须保留票据。OFFLINE_EMBED_FAIL_AT=2 ${"说明".repeat(400)}`).join("\n\n"), "财务");
  await expect.poll(() => embedded(app, doc.id)).toBe(32);
  await page.reload();
  const maintenance = page.getByTestId("index-maintenance");
  await maintenance.locator(":scope > summary").click();
  await expect(maintenance).toContainText("自动建立索引已停止");
  await expect(page.getByText("待处理 32/40", { exact: true })).toBeVisible();
  expect(embedded(app, doc.id)).toBe(32);
  const charged = app.readRows("SELECT id FROM model_requests WHERE mode='embedding'").length;
  const completed = await build(page);
  expect(completed.indexed).toBe(40);
  expect(app.readRows("SELECT id FROM model_requests WHERE mode='embedding'")).toHaveLength(charged + 1);
});
