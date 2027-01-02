import type { Page } from "@playwright/test";
import { savedAnswerText } from "../../src/lib/ai/answer-text";
import { decodePersistedAssistantToolMessage, decodePersistedUserMessage } from "../../src/lib/ai/ui-message";
import type { StoredMessage } from "../../src/features/chat/page-utils";
import { chatTitle } from "../helpers/chat-header";
import { test, expect, type RealModel } from "../helpers/real-model";
import { browserApi, browserData } from "../helpers/browser-api";
import { openRecentConversations } from "../helpers/conversations";

/*
 * Conversations against a real model (`npm run test:real`): answers that stream
 * for real, at the provider's own pace, in several conversations at once.
 * Timings are printed and attached, not judged (they depend on the provider);
 * what is judged is that each answer is shown and saved once, whole, and that
 * nothing sent comes back into a message box.
 */
test.describe.configure({ timeout: 300_000 });

const ask = (topic: string) => `Write about 400 words on ${topic}, in plain paragraphs, no headings, no lists, no tools.`;
const title = (page: Page) => chatTitle(page);
const box = (page: Page) => page.getByPlaceholder(/输入你的问题/);
const rows = (page: Page, role: "user" | "assistant") => page.getByTestId("message-list").locator(`[data-message-role="${role}"]`);
// The answer's own text, not its reasoning, which folds away once the text begins.
const body = (page: Page, index: number) => rows(page, "assistant").nth(index).locator("[data-chat-copy-body] .markdown-message");
const replyText = async (page: Page, index: number) => (await body(page, index).allInnerTexts()).join("\n\n");
const answerLength = async (page: Page, index = 0) => (await replyText(page, index)).length;
const stopButton = (page: Page) => page.getByRole("button", { name: "停止", exact: true });
async function send(page: Page, text: string, index = 0) {
  await box(page).fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/chat"),
    page.getByRole("button", { name: "发送", exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  const userId = response.request().postDataJSON().messages.at(-1).id as string;
  const headers = response.headers();
  const execution = headers["x-chat-run-id"] ?? headers["x-chat-usage-id"];
  expect(execution).toBeTruthy();
  await expect(rows(page, "user").nth(index)).toHaveAttribute("data-message-id", userId);
  await expect.poll(() => answerLength(page, index), { timeout: 60_000 }).toBeGreaterThan(index ? 0 : 40);
  const answerId = await rows(page, "assistant").nth(index).getAttribute("data-message-id");
  expect(answerId).toBeTruthy();
  return { chatId: headers["x-chat-id"], userId, text, execution, answerId };
}
type Sent = Awaited<ReturnType<typeof send>>;

// Compare the complete prose independent of Markdown emphasis, paragraph
// spacing, and punctuation. A duplicated or missing passage still differs.
const prose = (text: string) => text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");
async function verifyTurns(page: Page, real: RealModel, id: string, turns: (Sent & { stopped?: boolean })[]) {
  const history = await browserData(page, `${real.origin}/api/conversations/${id}/messages`) as StoredMessage[];
  expect(history.map(row => row.role)).toEqual(turns.flatMap(() => ["user", "assistant"]));
  await expect(rows(page, "user")).toHaveCount(turns.length);
  await expect(rows(page, "assistant")).toHaveCount(turns.length);
  const answers: string[] = [];
  for (const [index, sent] of turns.entries()) {
    const question = history[2 * index], answer = history[2 * index + 1];
    expect(sent.chatId).toBe(id);
    expect(question.clientMessageId).toBe(sent.userId);
    expect(decodePersistedUserMessage(question.content)?.text ?? question.content).toBe(sent.text);
    expect(answer.clientMessageId).toBe(sent.answerId);
    const reply = decodePersistedAssistantToolMessage(answer.content);
    expect(reply?.runId ?? reply?.usageId).toBe(sent.execution);
    expect(answer.status).toBe(sent.stopped ? "error" : "success");
    expect(reply?.completion?.delivery).toBe(sent.stopped ? "stopped" : "reported");
    const text = reply!.text.trim();
    expect(text.length).toBeGreaterThan(index ? 0 : 40);
    await expect(rows(page, "user").nth(index)).toHaveAttribute("data-message-id", sent.userId);
    await expect(rows(page, "assistant").nth(index)).toHaveAttribute("data-message-id", sent.answerId!);
    await expect(body(page, index)).toHaveCount(savedAnswerText(reply!).sections.length);
    await expect.poll(async () => prose(await replyText(page, index))).toBe(prose(text));
    answers.push((await replyText(page, index)).replace(/\s+/g, " ").trim());
  }
  return answers;
}
async function answered(page: Page, real: RealModel, id: string) {
  await expect.poll(async () => (await browserData(page, `${real.origin}/api/conversations/${id}`) as { answering: boolean }).answering, { timeout: 120_000 }).toBe(false);
}

test("switching between conversations answering at once shows each where it has got to @real", async ({ page, real }, info) => {
  const names = ["甲", "乙", "丙", "丁"];
  const topics = ["tides", "volcanoes", "honeybees", "glassmaking"];
  const log: string[] = [];
  const note = (line: string) => { log.push(line); console.log(line); };

  // The first conversation is made by its first message.
  await page.goto(`${real.origin}/chat`);
  const sent = [await send(page, ask(topics[0]))];
  await expect.poll(async () => (await browserData(page, `${real.origin}/api/conversations`) as unknown[]).length).toBe(1);
  const ids = [(await browserData(page, `${real.origin}/api/conversations`) as { id: string }[])[0].id];
  expect((await browserApi(page, `${real.origin}/api/conversations/${ids[0]}`, "PATCH", { title: names[0] })).status).toBe(200);
  for (const name of names.slice(1)) ids.push((await browserApi(page, `${real.origin}/api/conversations`, "POST", { title: name })).body.data.id);
  const sidebar = await openRecentConversations(page);
  const row = (name: string) => sidebar.getByRole("button", { name: new RegExp(`^${name}`) });
  const readAgain: string[] = [];
  page.on("request", request => { const match = request.url().match(/\/api\/chat\/([^/]+)\/stream/); if (request.method() === "GET" && match) readAgain.push(names[ids.indexOf(match[1])] ?? match[1]); });
  await page.evaluate(() => {
    const target = window as unknown as { __long: number[] };
    target.__long = [];
    new PerformanceObserver(list => { for (const entry of list.getEntries()) target.__long.push(Math.round(entry.duration)); }).observe({ type: "longtask" });
  });
  const takeLong = () => page.evaluate(() => { const target = window as unknown as { __long: number[] }; const all = target.__long; target.__long = []; return all; });
  for (const index of [1, 2]) {
    await row(names[index]).click(); await expect(title(page)).toHaveText(names[index]);
    sent.push(await send(page, ask(topics[index])));
  }
  async function switchTo(name: string) {
    await takeLong();
    const started = Date.now();
    await row(name).click();
    await expect(title(page)).toHaveText(name);
    await expect(rows(page, "assistant")).toHaveAttribute("data-message-id", sent[names.indexOf(name)].answerId!);
    await expect.poll(() => answerLength(page), { timeout: 30_000 }).toBeGreaterThan(40);
    const shownIn = Date.now() - started;
    const first = await answerLength(page);
    await page.waitForTimeout(1200);
    const later = await answerLength(page);
    expect(later, "an answer on screen never goes back").toBeGreaterThanOrEqual(first);
    expect(await box(page).inputValue(), "nothing sent comes back into the message box").toBe("");
    note(`→ ${name}: shown in ${shownIn} ms, answer ${first} → ${later} chars over 1.2 s${await stopButton(page).isVisible() ? " (still answering)" : ""}, long tasks ${JSON.stringify(await takeLong())}`);
  }
  for (const name of ["甲", "乙", "丙", "甲", "乙"]) await switchTo(name);
  // A fourth: three are now behind, one more than are read in the background.
  await row("丁").click(); await expect(title(page)).toHaveText("丁");
  sent.push(await send(page, ask(topics[3])));
  for (const name of ["甲", "乙", "丙", "丁"]) await switchTo(name);
  note(`read again from the service: ${JSON.stringify(readAgain)}`);

  // Each answer ends, is saved once, and shows as kept here what opening it afresh shows.
  const kept: string[] = [];
  for (const [index, id] of ids.entries()) {
    await answered(page, real, id);
    await row(names[index]).click(); await expect(title(page)).toHaveText(names[index]);
    await expect(stopButton(page)).toHaveCount(0);
    kept.push(...await verifyTurns(page, real, id, [sent[index]]));
    expect(await box(page).inputValue()).toBe("");
  }
  for (const [index, id] of ids.entries()) {
    await page.goto(`${real.origin}/chat?conversationId=${id}`);
    await expect(title(page)).toHaveText(names[index]);
    await expect.poll(() => answerLength(page)).toBeGreaterThan(40);
    expect(await verifyTurns(page, real, id, [sent[index]])).toEqual([kept[index]]);
  }
  await info.attach("switching", { body: log.join("\n"), contentType: "text/plain" });
});

test("an answer read again after a reload, then stopped, is kept once and the next question goes on from it @real", async ({ page, real }) => {
  const id = (await browserApi(page, `${real.origin}/api/conversations`, "POST", { title: "Reload and stop" })).body.data.id;
  await page.goto(`${real.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("Reload and stop");
  const first = { ...await send(page, ask("lighthouses")), stopped: true };
  // Reloaded mid-answer: read again from the service, once, and still moving.
  await page.reload();
  await expect(rows(page, "assistant")).toHaveAttribute("data-message-id", first.answerId!);
  await expect.poll(() => answerLength(page), { timeout: 30_000 }).toBeGreaterThan(40);
  const before = await answerLength(page);
  await expect(stopButton(page)).toBeVisible();
  await expect.poll(() => answerLength(page), { timeout: 15_000 }).toBeGreaterThan(before);
  const [stopping] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "DELETE" && new URL(response.url()).pathname === `/api/chat/${id}/stream`),
    stopButton(page).click(),
  ]);
  expect((await stopping.json()).data.stopped).toBe(true);
  await answered(page, real, id);
  await expect(stopButton(page)).toHaveCount(0);
  const [stopped] = await verifyTurns(page, real, id, [first]);
  expect(await box(page).inputValue()).toBe("");
  // The conversation goes on from what was kept.
  const next = await send(page, "In one sentence, what was your previous answer about?", 1);
  await answered(page, real, id);
  const [previous] = await verifyTurns(page, real, id, [first, next]);
  expect(previous).toBe(stopped);
  await expect.poll(() => replyText(page, 1)).toMatch(/lighthouse|灯塔/i);
});
