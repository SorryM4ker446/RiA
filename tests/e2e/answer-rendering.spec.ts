import { expect, test, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";

const now = "2026-11-17T09:00:00Z";
const answerText = [
  "这是一个 TypeScript 函数：",
  "",
  "```ts",
  "export function add(a: number, b: number): number {",
  "  // 两数相加",
  "  return a + b;",
  "}",
  "```",
  "",
  "质能方程 $E=mc^2$，以及积分：",
  "",
  "\\[\\int_0^1 x^2\\,dx = \\frac{1}{3}\\]",
  "",
  "价格是 $5 和 $10，不是公式。",
  "",
  "```mermaid",
  "graph LR",
  "  A[开始] --> B{判断}",
  "  B -->|是| C[结束]",
  "```",
  "",
  "```mermaid",
  "graph LR",
  "  A -->",
  "```",
  "",
  "```",
  "plain text block",
  "```",
].join("\n");
const history = [
  { id: "row-u", clientMessageId: "user-1", role: "user", content: "演示一下代码、公式和图表", createdAt: now },
  { id: "row-a", clientMessageId: "assistant-1", role: "assistant", content: answerText, createdAt: now },
];

async function open(page: Page, content = answerText) {
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [{ id: "chat-rich", title: "渲染", lastMessageAt: now, messageCount: history.length }] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [history[0], { ...history[1], content }] } }));
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/conversations/events", route => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: "retry: 600000\n\nevent: ready\ndata: {\"answering\":[]}\n\n" }));
  await page.goto("/chat?conversationId=chat-rich");
  const answer = page.getByTestId("message-list").locator('[data-message-role="assistant"]').last();
  if (content === answerText) await expect(answer).toContainText("这是一个 TypeScript 函数");
  return answer;
}

test("code is highlighted under a header with its language and a copy control", async ({ page }) => {
  const answer = await open(page);
  const code = answer.locator(".code-block").first();
  await expect(code.locator(".code-block-lang")).toHaveText("ts");
  await expect(code.locator(".hljs-keyword").first()).toHaveText("export");
  await expect(code.locator(".hljs-comment")).toHaveText("// 两数相加");
  const copy = code.getByRole("button", { name: "复制代码" });
  await expect(copy).toBeVisible();
  const block = code.locator("pre");
  await copy.press("Tab");
  await expect(block).toBeFocused();
  await expect(block).toHaveCSS("outline-style", "solid");
  await expect(block).toHaveCSS("border-radius", "0px");
  // A fence without a language is plain text, not guessed at.
  const plain = answer.locator(".code-block").filter({ hasText: "plain text block" });
  await expect(plain.locator(".code-block-lang")).toHaveText("文本");
  await expect(plain.locator("[class^='hljs-']")).toHaveCount(0);
});

test("formulas are typeset, and dollar amounts stay text", async ({ page }) => {
  const answer = await open(page);
  await expect(answer.locator(".katex")).toHaveCount(2);
  await expect(answer.locator(".katex-display")).toHaveCount(1);
  await expect(answer).toContainText("价格是 $5 和 $10，不是公式。");
  // The formula's own text is kept for screen readers and copying (KaTeX's MathML).
  await expect(answer.locator(".katex annotation").first()).toHaveText("E=mc^2");
});

test("numeric math, currency and literal examples survive rendering in the same answer", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async text => { document.documentElement.dataset.copiedText = text; };
  });
  const content = [
    "第 3 位由 $0$ 翻转为 $1$。仍为 $00101$。价格 $5 + $10。",
    "反向由 \\(1\\) 翻转为 \\(0\\)，另有 $0.32 > 0.06$。",
    "",
    "- $$11011 \\to 11111$$",
    "- \\[x^2\\]",
    "",
    "$$\na\n\n+b\n$$",
    "",
    "示例 `$0$` 与 $2x$",
    "```math",
    "\\(0\\) $00101$",
    "```",
  ].join("\n");
  const answer = await open(page, content);
  await expect(answer).toContainText("第 3 位由");
  await expect(answer.locator(".katex annotation")).toHaveText(["0", "1", "00101", "1", "0", "0.32 > 0.06", "11011 \\to 11111", "x^2", "a +b", "2x"]);
  await expect(answer.locator(".katex-error")).toHaveCount(0);
  await expect(answer.locator("li .katex-display")).toHaveCount(2);
  await expect(answer.locator(".katex-display")).toHaveCount(3);
  await expect(answer).toContainText("价格 $5 + $10。");
  await expect(answer.locator("p code")).toHaveText("$0$");
  await expect(answer.locator(".code-block pre")).toHaveText("\\(0\\) $00101$");
  await answer.screenshot({ path: test.info().outputPath("numeric-formulas.png"), animations: "disabled" });
  await answer.getByRole("button", { name: "复制代码" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-copied-text", "\\(0\\) $00101$");
  await answer.getByRole("button", { name: "复制这条回答", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-copied-text", content);
});

test("wide formulas scroll within a narrow answer and invalid TeX stays readable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const digits = "0123456789".repeat(16);
  const answer = await open(page, "行内 $" + digits + "$。\n\n$$" + digits + "$$\n\n未闭合 $\\frac{" + digits + "$");
  const message = answer.locator(".markdown-message");
  await expect(message.locator(".katex annotation")).toHaveText([digits, digits]);
  await expect(message.locator(".katex-error")).toHaveText("\\frac{" + digits);
  await page.evaluate(() => document.fonts.ready);
  for (const formula of [message.locator(".katex").first(), message.locator(".katex-display")]) {
    expect(await formula.evaluate(el => {
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft;
    })).toBeGreaterThan(0);
  }
  expect(await message.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("a diagram is drawn, its source is one click away, and one that does not parse shows its source and why", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const answer = await open(page);
  const diagrams = answer.locator(".mermaid-block");
  await expect(diagrams).toHaveCount(2);
  const drawn = diagrams.first();
  await expect(drawn.locator(".mermaid-diagram svg")).toBeVisible({ timeout: 15_000 });
  await expect(drawn.locator(".mermaid-diagram")).toContainText("判断");
  await drawn.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("answer-rendering.png"), animations: "disabled", fullPage: false });
  await drawn.getByRole("button", { name: "源码" }).click();
  await expect(drawn.locator("pre")).toContainText("A[开始] --> B{判断}");
  await drawn.getByRole("button", { name: "图表" }).click();
  await expect(drawn.locator(".mermaid-diagram svg")).toBeVisible();
  const broken = diagrams.nth(1);
  await expect(broken).toHaveAttribute("data-state", "failed", { timeout: 15_000 });
  await expect(broken.getByRole("status")).toContainText("这段图表没能画出来");
  await expect(broken.locator("pre")).toContainText("A -->");
  // Nothing Mermaid leaves behind while drawing stays in the page.
  await expect(page.locator("body > [id^='dmermaid']")).toHaveCount(0);
});
