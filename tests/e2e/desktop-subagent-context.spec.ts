import { expect, test, type Page } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";
import { join } from "node:path";
import { reportAnalysisTasks, seedBackgroundReports } from "../fixtures/report-lookups";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";

type Session = Awaited<ReturnType<typeof startDesktopWindow>>;
const parentOnly = "请按华南分部的口径核对，只采用已确认的报销期限。";
const handoff = "差旅资料只使用已确认的报销期限。";
const card = (page: Page) => page.getByRole("group", { name: "子代理：整理差旅资料", exact: true });

function requests(server: Session["server"], system: string) {
  return server.providerCalls.filter(call => !call.stream && call.messages.some(message =>
    message.role === "system" && JSON.stringify(message.content).includes(system)));
}

async function waitForParent(server: Session["server"], id: string) {
  await expect.poll(() => server.readRows("SELECT id FROM agent_runs WHERE chatId=? AND status='running'", id)).toEqual([]);
}

test("desktop preserves an ordered answer from separate report checks across reload @desktop", async () => {
  const session = await startDesktopWindow();
  const { page, server } = session;
  try {
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const { id } = (await browserApi(page, "/api/conversations", "POST", { title: "舞台记录" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + id);
    const draft = page.locator("textarea[data-chat-draft]");
    await expect(draft).toBeVisible();
    const { reports, index, question } = reportAnalysisTasks.find(task => task.scenario === "report-ordered-pair")!.build();
    const report = seedBackgroundReports(join(server.root, "app.db"), id, reports)[index];
    await draft.fill(`OFFLINE_REPORT_PAIR ${report} ${question}`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const answer = page.locator('[data-message-role="assistant"]');
    await expect(answer).toContainText("C-482/C-731");
    await waitForParent(server, id);
    const checks = server.providerCalls.filter(call => call.stream && JSON.stringify(call.messages).includes("OFFLINE_REPORT_PAIR"));
    const guidance = checks.map(call => JSON.stringify(call.messages.filter(message => message.role === "user")));
    expect(guidance).toHaveLength(3);
    expect(guidance[1]).not.toContain("different nth");
    expect(guidance[2]).toMatch(/different nth.*component alone cannot verify a combined answer/);
    await page.reload();
    await expect(answer).toContainText("C-482/C-731");
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", id);
    expect(rows).toHaveLength(1);
    const reply = decodePersistedAssistantToolMessage(String(rows[0].content));
    expect(reply?.completion?.delivery).toBe("reported");
    expect(reply?.text).toBe("C-482/C-731");
    expect(reply?.tools.map(item => item.output)).toMatchObject(["C-482", "C-731"].map(answer =>
      ({ id: report, answer, verification: { matches: true } })));
  } finally { await session.close(); }
});

for (const retry of [false, true]) test(retry
  ? "desktop retains a rejected scan and reports the corrected result after reload @desktop"
  : "desktop reports an existing result after reload while the proposed write stays unexecuted @desktop", async () => {
  const session = await startDesktopWindow();
  const { page, server } = session;
  try {
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const { id } = (await browserApi(page, "/api/conversations", "POST", { title: "赛事报告" })).body.data;
    const { reports, index } = reportAnalysisTasks.find(task => task.scenario === "report-finishers")!.build();
    await page.goto(server.origin + "/chat?conversationId=" + id);
    const draft = page.locator("textarea[data-chat-draft]");
    await expect(draft).toBeVisible();
    const report = seedBackgroundReports(join(server.root, "app.db"), id, reports, { delivered: true })[index];
    await draft.fill(`OFFLINE_HELD_REPORT ${report} ${retry ? "OFFLINE_CORRECT_EXTRACT " : ""}只核对已保存的报告，不执行提议的修改。`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const answer = page.locator('[data-message-role="assistant"]');
    await expect(answer).toContainText("已完赛人数 4");
    await waitForParent(server, id);
    const calls = server.providerCalls.filter(call => call.stream && JSON.stringify(call.messages).includes("OFFLINE_HELD_REPORT"));
    expect(JSON.stringify(calls[1].messages)).toMatch(/requested unit, range, filters and exceptions.*delimiters for exact fields/);
    await page.reload();
    await expect(answer).toContainText("已完赛人数 4");
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", id);
    expect(rows).toHaveLength(1);
    const reply = decodePersistedAssistantToolMessage(String(rows[0].content));
    expect(reply?.completion?.delivery).toBe("reported");
    expect(reply?.tools.map(item => item.toolName)).toEqual(retry
      ? ["checkSubagents", "analyzeReport", "analyzeReport"] : ["checkSubagents", "analyzeReport"]);
    if (retry) {
      expect(calls).toHaveLength(4);
      expect(JSON.stringify(calls[2].messages)).toContain("retryExtract");
      expect(reply?.tools[1].state).toBe("output-error");
      expect(JSON.parse(reply!.tools[1].errorText!).error.details.reason).toBe("invalid-report-extract");
    }
    expect(reply?.tools.at(-1)?.output).toMatchObject({ id: report, answer: "4", notRunCount: 1 });
  } finally { await session.close(); }
});

async function delegate(session: Session, mode: "fresh" | "summary" | "fork", scenario?: "empty" | "stop" | "pending") {
  const { page, server } = session;
  await expect(page.locator(".desktop-startup")).toHaveCount(0);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const { id } = (await browserApi(page, "/api/conversations", "POST", { title: "差旅资料" })).body.data;
  const endpoint = "/api/conversations/" + id;
  if (scenario === "stop") expect((await browserApi(page, endpoint, "PATCH", { approvalRule: "full" })).status).toBe(200);
  const marker = scenario === "pending" ? "OFFLINE_SUMMARY_GATE_handoff"
    : scenario === "empty" ? "OFFLINE_TRAVEL_HANDOFF_EMPTY" : "OFFLINE_TRAVEL_HANDOFF";
  for (const [role, content] of [["user", marker + " " + parentOnly], ["assistant", "好的。"]]) {
    expect((await browserApi(page, endpoint + "/messages", "POST", { clientMessageId: "prior-" + role, role, content })).status).toBe(201);
  }
  const url = server.origin + "/chat?conversationId=" + id;
  await page.goto(url);
  await expect(page.locator("[data-message-role='user']")).toContainText(parentOnly);
  const trigger = mode === "fork" || scenario === "pending" ? "OFFLINE_SUBAGENT_BG" : "OFFLINE_SUBAGENT";
  const pause = scenario === "stop" ? " OFFLINE_HOLD_AFTER_SAVE" : "";
  await page.locator("textarea[data-chat-draft]").fill(`${trigger} CONTEXT=${mode}${pause} 整理差旅资料，保存报销期限。`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  return { id, url };
}

for (const mode of ["fresh", "summary", "fork"] as const) test(`desktop shows ${mode} and delivers the corresponding sub-agent report once @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const { id } = await delegate(session, mode);
    const badge = card(page).locator(`[data-context="${mode}"][data-context-requested="${mode}"]`);
    await expect(card(page)).toHaveAttribute("data-status", "done");
    await expect(badge).toBeVisible();
    await expect(badge).not.toHaveAttribute("data-context-reason", /.+/);
    await expect.poll(() => server.readRows("SELECT status, delivered, background FROM subagent_runs WHERE chatId=?", id))
      .toEqual([{ status: "done", delivered: 1, background: Number(mode === "fork") }]);
    await waitForParent(server, id);
    const child = requests(server, "You are a sub-agent of RiA");
    expect(child).toHaveLength(2);
    const first = JSON.stringify(child[0].messages);
    expect(first).toContain("查看差旅资料，并把报销期限保存");
    expect(first).not.toContain("subagent-call");
    expect(first.includes(parentOnly)).toBe(mode === "fork");
    expect(first.includes(handoff)).toBe(mode === "summary");
    const summaries = requests(server, "Write a handoff");
    expect(summaries).toHaveLength(mode === "summary" ? 1 : 0);
    if (mode === "summary") {
      expect(JSON.stringify(summaries[0].messages)).toContain(parentOnly);
      expect(await browserData(page, `/api/conversations/${id}/summary`)).toBeNull();
    }
    await page.reload();
    await expect(badge).toBeVisible();
    await card(page).locator("summary").click();
    await expect(card(page)).toContainText("已查看差旅资料");
    expect(server.providerCalls.filter(call => call.stream && JSON.stringify(call.messages).includes("已查看差旅资料"))).toHaveLength(1);
    expect(server.readRows("SELECT key FROM memories")).toEqual([]);
  } finally { await session.close(); }
});

test("desktop retains the failed handoff reason and does not run without prior constraints @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const { id } = await delegate(session, "summary", "empty");
    const reason = card(page).locator('[data-context-requested="summary"][data-context-reason="summary-failed"]:not([data-context])');
    await expect(card(page)).toHaveAttribute("data-status", "failed");
    await expect(reason).toHaveText("未应用主对话摘要 · 未能生成摘要");
    await waitForParent(server, id);
    await page.reload();
    await expect(reason).toHaveText("未应用主对话摘要 · 未能生成摘要");
    expect(requests(server, "Write a handoff")).toHaveLength(1);
    expect(requests(server, "You are a sub-agent of RiA")).toHaveLength(0);
  } finally { await session.close(); }
});

for (const status of ["stopped", "interrupted"]) test(`a background handoff ${status} while summarizing retains only the requested mode @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const { id, url } = await delegate(session, "summary", "pending");
    await expect.poll(() => requests(server, "Write a handoff").length).toBe(1);
    await waitForParent(server, id);
    const badge = () => card(session.page).locator('[data-context-requested="summary"]:not([data-context])');
    await expect(badge()).toHaveText("正在准备主对话摘要");
    if (status === "stopped") {
      await card(page).getByRole("button", { name: "停止子代理「整理差旅资料」" }).click();
      await expect(card(page)).toHaveAttribute("data-status", status);
      await expect(badge()).toHaveText("未应用主对话摘要");
    }
    await session.restart();
    await session.page.goto(url);
    await expect(card(session.page)).toHaveAttribute("data-status", status);
    await expect(badge()).toHaveText("未应用主对话摘要");
    const [record] = await browserData(session.page, `/api/conversations/${id}/subagents`);
    expect(record.contextInfo).toEqual({ requested: "summary" });
    expect(requests(server, "Write a handoff")).toHaveLength(1);
    expect(requests(server, "You are a sub-agent of RiA")).toHaveLength(0);
  } finally { await session.close(); }
});

test("a background summary completed before the desktop event subscription refreshes on connection @desktop", async () => {
  const session = await startDesktopWindow();
  let connect!: () => void;
  const gate = new Promise<void>(resolve => { connect = resolve; });
  try {
    const { page, server } = session;
    const { id } = await delegate(session, "summary", "pending");
    await expect.poll(() => requests(server, "Write a handoff").length).toBe(1);
    await waitForParent(server, id);
    await page.route("**/api/conversations/events", async route => { await gate; await route.continue(); });
    await page.reload();
    await expect(card(page)).toContainText("正在准备主对话摘要");
    server.releaseProvider("handoff");
    await expect.poll(() => server.readRows("SELECT status FROM subagent_runs WHERE chatId=?", id)).toEqual([{ status: "done" }]);
    await expect(card(page)).toHaveAttribute("data-status", "running");
    connect();
    await expect(card(page)).toHaveAttribute("data-status", "done");
    await expect(card(page).locator('[data-context="summary"]')).toBeVisible();
    await card(page).locator("summary").click();
    await expect(card(page)).toContainText("已查看差旅资料");
  } finally { connect(); await session.close(); }
});

test("stopping a background fork after a write keeps its receipt and never replays it on restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const { id, url } = await delegate(session, "fork", "stop");
    await expect.poll(() => requests(server, "You are a sub-agent of RiA").length).toBe(2);
    await waitForParent(server, id);
    const writes = () => server.readRows("SELECT id, value, updatedAt FROM memories WHERE key=?", "差旅规程");
    const saved = writes();
    expect(saved).toMatchObject([{ value: "回程后十个工作日内提交费用核销申请。" }]);
    await card(page).getByRole("button", { name: "停止子代理「整理差旅资料」" }).click();
    await expect(card(page)).toHaveAttribute("data-status", "stopped");
    await session.restart();
    await session.page.goto(url);
    await expect(card(session.page)).toHaveAttribute("data-status", "stopped");
    await expect(card(session.page).locator('[data-context="fork"]')).toBeVisible();
    expect(server.readRows("SELECT status FROM subagent_runs WHERE chatId=?", id)).toEqual([{ status: "stopped" }]);
    expect(server.readRows("SELECT state FROM agent_steps WHERE toolName='saveKnowledgeEntry'")).toEqual([{ state: "done" }]);
    expect(writes()).toEqual(saved);
    expect(requests(server, "You are a sub-agent of RiA")).toHaveLength(2);
  } finally { await session.close(); }
});
