import { expect, test, type Page } from "@playwright/test";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { encodePersistedAssistantToolMessage, getReasoningFromUIMessage, getTextFromUIMessage, stepsOfMessage } from "../../src/lib/ai/ui-message";
import { controlledChatStream, type StreamWindow } from "../helpers/chat-stream";
import { useLightTheme } from "../helpers/theme";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { openExecutionDetails } from "../helpers/execution-records";
import { chooseFromSlashMenu } from "../helpers/slash-menu";
import { testPng } from "../helpers/model-provider";
import { createHash } from "node:crypto";

type HistoryMessage = { id: string; clientMessageId: string; role: "user" | "assistant"; content: string; createdAt: string; status?: "success" | "error" };
const now = "2026-08-30T00:00:00Z";
const userMessage: HistoryMessage = { id: "row-u", clientMessageId: "user-1", role: "user", content: "Original question", createdAt: now };
const assistantMessage: HistoryMessage = { id: "row-a", clientMessageId: "assistant-1", role: "assistant", content: "Original answer", createdAt: now };
const pendingMessage: HistoryMessage = { id: "row-p", clientMessageId: "pending-1", role: "assistant", createdAt: now, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
  type: "assistant-tool-message", text: "Please approve this task",
  tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input: { title: "Task" }, approval: { id: "approval-1" } }],
}) };

const submissionLookup = /\/api\/conversations\/chat-actions\/messages\/[^/]+\?submission=1$/;

// These browser tests isolate UI interactions; server/SQLite behavior is tested by test:server.
async function mockHistory(page: Page, history: HistoryMessage[]) {
  await page.route("**/api/models", (route) => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" }) }));
  await page.route("**/api/conversations", (route) => route.fulfill({ json: { data: [{ id: "chat-actions", title: "Actions", lastMessageAt: now, messageCount: history.length }] } }));
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: history } }));
  await page.route(submissionLookup, route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    return route.fulfill({ json: { data: history.some(row => row.role === "user" && row.clientMessageId === id) } });
  });
  await page.route("**/api/conversations/*/runs?*", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
}

function streamBody(chunks: object[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

test("another window waits to recover a submission until its delayed POST is acknowledged", async ({ page, context }) => {
  const history = [userMessage, assistantMessage];
  await mockHistory(page, history);
  let release!: () => void, posted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const request = new Promise<void>(resolve => { posted = resolve; });
  const text = "A slow submission shared by two windows";
  await page.route("**/api/chat", async route => {
    const { id } = route.request().postDataJSON().messages.at(-1);
    posted();
    await gate;
    history.push({ id: "slow-row", clientMessageId: id, role: "user", content: text, createdAt: now });
    await route.fulfill({
      contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
      body: streamBody([{ type: "data-submission-saved", data: id, transient: true }, { type: "finish", finishReason: "stop" }]),
    });
  });
  const other = await context.newPage();
  let lookups = 0;
  try {
    await mockHistory(other, history);
    await other.route(submissionLookup, route => { lookups++; return route.fulfill({ json: { data: false } }); });
    await page.goto("/chat?conversationId=chat-actions");
    await page.locator("textarea[data-chat-draft]").fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await request;
    await other.goto("/chat?conversationId=chat-actions");
    await expect.poll(() => other.evaluate(async () =>
      (await navigator.locks.query()).pending?.some(lock => lock.name?.startsWith("ria.chat.submission/chat-actions/")))).toBe(true);
    expect(lookups).toBe(0);
    release();
    await expect(other.getByText(text, { exact: true })).toBeVisible();
    await expect(other.locator("textarea[data-chat-draft]")).toHaveValue("");
    expect(lookups).toBe(0);
  } finally { release(); await other.close(); }
});

test("the chat context menu preserves the draft selection and scopes select all to the message or code", async ({ page }) => {
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "Before the code.\n\n```text\nkeep this line\n```\n\nAfter the code." }]);
  await page.goto("/chat");
  await expect(page.getByText("After the code.", { exact: true })).toBeVisible();
  const draft = page.locator("textarea[data-chat-draft]");
  const menu = page.getByRole("menu", { name: "右键菜单" });
  const command = (name: string) => menu.getByRole("menuitem", { name, exact: true });

  await draft.click({ button: "right" });
  await expect(command("剪切")).toBeDisabled();
  await expect(command("撤销")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(draft).toBeFocused();
  await page.keyboard.insertText("Hello 世界");
  await draft.evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(6, 8, "backward"));
  await draft.click({ button: "right", position: { x: 3, y: 3 } });
  await expect(command("剪切")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(draft).toBeFocused();
  await expect.poll(() => draft.evaluate(node => {
    const input = node as HTMLTextAreaElement;
    return [input.selectionStart, input.selectionEnd, input.selectionDirection];
  })).toEqual([6, 8, "backward"]);
  await draft.press("Shift+F10");
  await command("删除").click();
  await expect(draft).toHaveValue("Hello ");
  await draft.press("Shift+F10");
  await command("撤销").click();
  await expect(draft).toHaveValue("Hello 世界");
  await draft.press("Shift+F10");
  await command("重做").click();
  await expect(draft).toHaveValue("Hello ");

  const answer = page.locator('[data-message-role="assistant"] [data-chat-copy-body]');
  const code = answer.locator("pre");
  await code.press("Shift+F10");
  await expect(command("复制")).toBeDisabled();
  await command("全选").click();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim())).toBe("keep this line");
  await answer.press("Shift+F10");
  await command("全选").click();
  const inAnswer = await answer.evaluate(node => node.contains(window.getSelection()?.getRangeAt(0).commonAncestorContainer ?? null));
  expect(inAnswer).toBe(true);
  await expect(draft).toHaveValue("Hello ");

  await page.setViewportSize({ width: 900, height: 640 });
  await draft.click({ button: "right", position: { x: 12, y: 50 } });
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const [popup, editor] = await Promise.all([menu.boundingBox(), draft.boundingBox()]);
    return Boolean(popup && editor && popup.x >= 0 && popup.y >= 0 && popup.x + popup.width <= 900 &&
      popup.y + popup.height <= 640 && popup.y < editor.y);
  }).toBe(true);
});

test("the chat image menu restores a backward selection on Escape and closes when the transcript scrolls", async ({ page }) => {
  const url = "/api/media/11111111-1111-4111-8111-111111111111";
  const text = "Keep this text selected";
  await mockHistory(page, [
    { ...userMessage, content: "__USER_MESSAGE__:" + JSON.stringify({ type: "user-message", text, files: [{ url, mediaType: "image/png" }] }) },
    { ...assistantMessage, content: Array.from({ length: 16 }, (_, i) => `Paragraph ${i + 1} in a reply long enough to scroll.`).join("\n\n") },
  ]);
  await page.route(`**${url}`, route => route.fulfill({ contentType: "image/png", body: testPng }));
  await page.goto("/chat");
  const menu = page.getByRole("menu", { name: "右键菜单" });
  const image = page.getByTestId("message-image").locator("img");
  const transcript = page.getByTestId("message-list");
  await image.scrollIntoViewIfNeeded();
  await page.getByText(text, { exact: true }).evaluate(node => {
    const content = node.firstChild!;
    window.getSelection()!.setBaseAndExtent(content, content.textContent!.length, content, 0);
  });
  await image.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "复制图片" })).toBeVisible();
  const initialScroll = await transcript.evaluate(node => node.scrollTop);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(transcript.locator('[data-message-role="user"] [data-chat-copy-body]')).toBeFocused();
  await expect.poll(() => page.evaluate(() => {
    const selection = window.getSelection()!;
    return [selection.toString(), selection.anchorOffset, selection.focusOffset];
  })).toEqual([text, text.length, 0]);
  expect(await transcript.evaluate(node => node.scrollTop)).toBe(initialScroll);

  await image.click({ button: "right" });
  await expect(menu).toBeVisible();
  const scrolledTo = await transcript.evaluate(node => {
    node.scrollTop += node.scrollHeight - node.clientHeight - node.scrollTop >= 50 ? 50 : -50;
    return node.scrollTop;
  });
  expect(scrolledTo).not.toBe(initialScroll);
  await expect(menu).toBeHidden();
  expect(await transcript.evaluate(node => node.scrollTop)).toBe(scrolledTo);
});

test("portrait and landscape attachments keep their controls over the image at different window widths", async ({ page }) => {
  const sizes = [{ width: 240, height: 480 }, { width: 480, height: 240 }];
  const files = sizes.map((_, index) => ({ url: `/api/media/11111111-1111-4111-8111-11111111111${index}`, mediaType: "image/png" }));
  const pngs = await page.evaluate(dimensions => dimensions.map(({ width, height }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas.toDataURL().split(",")[1];
  }), sizes);
  await mockHistory(page, [
    { ...userMessage, content: "__USER_MESSAGE__:" + JSON.stringify({ type: "user-message", text: "Two pictures", files }) },
    assistantMessage,
  ]);
  for (const [index, file] of files.entries()) {
    await page.route(`**${file.url}`, route => route.fulfill({ contentType: file.mediaType, body: Buffer.from(pngs[index], "base64") }));
  }
  await page.goto("/chat");
  const pictures = page.getByTestId("message-image");
  await expect(pictures).toHaveCount(sizes.length);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [index, size] of sizes.entries()) {
      const picture = pictures.nth(index);
      const image = picture.getByRole("img");
      await expect.poll(() => image.evaluate((node: HTMLImageElement) => {
        const bounds = node.getBoundingClientRect();
        return bounds.width / bounds.height;
      })).toBeCloseTo(size.width / size.height, 2);
      await image.hover();
      const toolbar = picture.locator(".chat-picture-actions");
      await expect(toolbar).toHaveCSS("opacity", "1");
      const [imageBox, toolbarBox] = await Promise.all([image.boundingBox(), toolbar.boundingBox()]);
      expect(imageBox!.height).toBeLessThanOrEqual(420);
      expect(toolbarBox!.x).toBeGreaterThanOrEqual(imageBox!.x);
      expect(toolbarBox!.x + toolbarBox!.width).toBeLessThanOrEqual(imageBox!.x + imageBox!.width);
      expect(toolbarBox!.y).toBeGreaterThanOrEqual(imageBox!.y);
      expect(toolbarBox!.y + toolbarBox!.height).toBeLessThanOrEqual(imageBox!.y + imageBox!.height);
    }
  }
});

test("copying a chat formula keeps one TeX source and respects partial selections", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async text => { document.documentElement.dataset.menuCopy = text; };
    window.addEventListener("copy", event => {
      document.documentElement.dataset.keyboardCopy = event.defaultPrevented ? event.clipboardData!.getData("text/plain") : "native";
      event.preventDefault(); // Observe the browser command without changing the system clipboard.
    });
  });
  const sentence = "第 3 位由 $0$ 翻转为 $1$。仍为 $00101$。";
  const content = [sentence, "", "\\[\\sqrt{x^2}\\]", "", "|步骤|值|", "|---|---|", "|结果|$00101$|",
    "", "```text", "keep $1$", "```"].join("\n");
  await mockHistory(page, [userMessage, { ...assistantMessage, content }]);
  await page.goto("/chat?conversationId=chat-actions");
  const body = page.locator('[data-message-role="assistant"] [data-chat-copy-body]');
  const html = page.locator("html");
  const menu = page.getByRole("menu", { name: "右键菜单" });
  await expect(body.locator(".katex annotation")).toHaveText(["0", "1", "00101", "\\sqrt{x^2}", "00101"]);
  await body.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "全选" }).click();
  await body.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "复制", exact: true }).click();
  const expected = sentence + "\n\n$$\\sqrt{x^2}$$\n步骤\t值\n结果\t$00101$\n\nkeep $1$";
  await expect(html).toHaveAttribute("data-menu-copy", expected);
  await expect(body).toBeFocused();
  await page.keyboard.press("Control+c");
  await expect(html).toHaveAttribute("data-keyboard-copy", expected);
  await body.locator("tbody tr").evaluate(row => window.getSelection()!.selectAllChildren(row));
  await page.keyboard.press("Control+c");
  await expect(html).toHaveAttribute("data-keyboard-copy", "结果\t$00101$");

  const display = body.locator(".katex-display");
  await display.evaluate(node => window.getSelection()!.selectAllChildren(node));
  await display.locator("svg").click({ button: "right", position: { x: 2, y: 2 } });
  await menu.getByRole("menuitem", { name: "复制", exact: true }).click();
  await expect(html).toHaveAttribute("data-menu-copy", "$$\\sqrt{x^2}$$");

  const digits = body.locator(".katex").nth(2).locator(".katex-html .mord");
  await digits.evaluate(node => window.getSelection()!.setBaseAndExtent(node.firstChild!, 4, node.firstChild!, 1));
  await page.keyboard.press("Control+c");
  await expect(html).toHaveAttribute("data-keyboard-copy", "010");
  await digits.evaluate(node => window.getSelection()!.selectAllChildren(node));
  await page.keyboard.press("Control+c");
  await expect(html).toHaveAttribute("data-keyboard-copy", "$00101$");
  await digits.evaluate(node => window.getSelection()!.setBaseAndExtent(node.closest("p")!, 0, node.firstChild!, 3));
  await body.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "复制", exact: true }).click();
  await expect(html).toHaveAttribute("data-menu-copy", "第 3 位由 $0$ 翻转为 $1$。仍为 001");

  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("keep my selection");
  await draft.selectText();
  await draft.press("Control+c");
  await expect(html).toHaveAttribute("data-keyboard-copy", "native");
});

test("copying a formula with an image keeps the picture and one TeX source", async ({ page }) => {
  const url = "/api/media/11111111-1111-4111-8111-111111111111";
  await page.addInitScript(() => {
    window.addEventListener("copy", event => event.preventDefault());
    navigator.clipboard.write = async items => {
      const html = document.documentElement;
      html.dataset.plainCopy = await (await items[0].getType("text/plain")).text();
      html.dataset.richCopy = await (await items[0].getType("text/html")).text();
    };
  });
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "结果 $x$。![图](" + url + ")" }]);
  await page.route("**" + url, route => route.fulfill({ contentType: "image/png", body: testPng }));
  await page.goto("/chat?conversationId=chat-actions");
  const body = page.locator('[data-message-role="assistant"] [data-chat-copy-body]');
  await expect(body.locator(".katex annotation")).toHaveText("x");
  await expect(body.locator("img")).toBeVisible();
  await body.focus();
  await body.evaluate(node => window.getSelection()!.selectAllChildren(node));
  await page.keyboard.press("Control+c");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-plain-copy", "结果 $x$。");
  await expect(html).toHaveAttribute("data-rich-copy", /结果 \$x\$。.*data:image\/png;base64,/s);
  await expect(html).not.toHaveAttribute("data-rich-copy", /data-chat-math|katex/);
});

test("the chat context menu preserves table columns and reports excess pasted images", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async text => { document.documentElement.dataset.copiedText = text; };
  });
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "| Task | Time |\n| --- | --- |\n| Fetch | 15 s |\n| Build | 60 s |" }]);
  await page.goto("/chat");
  const menu = page.getByRole("menu", { name: "右键菜单" });
  const body = page.locator("[data-chat-copy-body]").filter({ has: page.getByRole("table") });
  await body.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "全选" }).click();
  await body.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "复制", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-copied-text", "Task\tTime\nFetch\t15 s\nBuild\t60 s");

  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("已有的草稿");
  const insertPlainText = await draft.evaluate((node, png) => {
    const data = new DataTransfer();
    data.setData("text/plain", "七张参考图");
    data.setData("text/html", `<p>七张参考图</p>${`<img src="data:image/png;base64,${png}">`.repeat(7)}`);
    return node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  }, testPng.toString("base64"));
  expect(insertPlainText).toBe(true);
  await expect(page.getByRole("alert").filter({ hasText: "未添加粘贴的图片" })).toContainText("每条消息最多添加 6 个附件。");
  await expect(draft).toHaveValue("已有的草稿");
  await expect(page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove')).toHaveCount(0);
});

test("pasting a clipboard picture keeps the accompanying draft text", async ({ page }) => {
  await page.addInitScript(png => {
    navigator.clipboard.read = async () => [new ClipboardItem({
      "text/plain": new Blob(["参考这个构图"], { type: "text/plain" }),
      "image/png": new Blob([Uint8Array.from(atob(png), char => char.charCodeAt(0))], { type: "image/png" }),
    })];
  }, testPng.toString("base64"));
  await mockHistory(page, [userMessage, assistantMessage]);
  await page.goto("/chat");
  // The draft is replaced when the initial conversation becomes active.
  await expect(page.getByText(assistantMessage.content, { exact: true })).toBeVisible();
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("已有草稿：");
  await draft.press("Shift+F10");
  const paste = page.getByRole("menuitem", { name: "粘贴", exact: true });
  await expect(paste).toBeVisible();
  const [upload] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/media/upload") && response.request().method() === "POST"),
    paste.click(),
  ]);
  expect(upload.ok()).toBe(true);
  await expect(draft).toHaveValue("已有草稿：参考这个构图");
  await expect(page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove')).toHaveCount(1);
});

for (const width of [1440, 390]) {
  test(`file permissions stay in place when execution activity appears at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockHistory(page, [userMessage, assistantMessage]);
    let releaseRuns!: () => void;
    const ready = new Promise<void>(resolve => { releaseRuns = resolve; });
    await page.route("**/api/conversations/*/runs?*", async route => {
      await ready;
      await route.fulfill({ json: { data: [{ id: "running-layout", goal: "Original question", status: "waiting_approval", startedAt: now, steps: [], budget: { maxSteps: 8, maxFailures: 2, deadlineMs: 120000 } }] } });
    });
    await page.goto("/chat");
    const permissions = page.getByRole("button", { name: /选择工作区|工作区：/ }).first();
    const records = page.getByRole("button", { name: "执行记录", exact: true });
    await expect(permissions).toBeVisible();
    await expect(records).not.toContainText("等待你回应");
    const before = (await permissions.boundingBox())!;
    const recordBefore = (await records.boundingBox())!;
    try {
      expect(before.x + before.width).toBeLessThanOrEqual(recordBefore.x);
    } finally {
      releaseRuns();
    }
    // A turn waiting on the user is the state the bar points out; the layout around it stays put.
    await expect(records).toContainText("等待你回应");
    const after = (await permissions.boundingBox())!;
    expect(after.x).toBeCloseTo(before.x, 1);
    expect(after.y).toBeCloseTo(before.y, 1);
    await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
  });
}

for (const { theme, cpuRate } of [{ theme: "dark", cpuRate: 1 }, { theme: "light", cpuRate: 1 }, { theme: "dark", cpuRate: 6 }] as const) {
test(`compact terminal approval expands above the permission toolbar in ${theme} theme${cpuRate > 1 ? " with CPU throttling" : ""}`, async ({ page }, testInfo) => {
  if (cpuRate > 1) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
  }
  await page.emulateMedia({ reducedMotion: theme === "dark" ? "no-preference" : "reduce" });
  await page.setViewportSize({ width: 1440, height: 960 });
  const command = "@'\n<!doctype html>\n<html lang=\"zh-CN\">\n  <title>RiA · 项目介绍</title>\n  <h1>你好，我是 RiA</h1>\n</html>\n'@ | Set-Content -LiteralPath .\\index.html -Encoding UTF8";
  await mockHistory(page, [
    { ...userMessage, content: "在授权目录里创建一个简单的 HTML 页面，介绍一下 RiA。" },
    { ...pendingMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
      type: "assistant-tool-message", text: "我会在项目目录中创建 index.html。请确认下方命令后执行。",
      tools: [{ toolName: "runTerminalCommand", toolCallId: "reference-command", state: "approval-requested", input: { grantId: "reference-folder", command, timeoutMs: 120000, binding: { cwd: "D:\\Projects\\ria-demo" } }, approval: { id: "reference-approval" } }],
    }) },
  ]);
  await page.goto("/chat");
  if (theme === "light") await useLightTheme(page);
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card).toBeVisible();
  await expect(card).toContainText("D:\\Projects\\ria-demo");
  // The command under review is shown without an extra click.
  const code = card.locator("pre");
  await expect(code).toBeVisible();
  await expect(code).toHaveText(command);
  const permissionsButton = page.getByRole("button", { name: /选择工作区|工作区：/ }).first();
  const permissions = (await permissionsButton.boundingBox())!;
  const composer = (await page.locator(".composer-surface").boundingBox())!;
  const initial = (await card.boundingBox())!;
  expect(initial.y + initial.height).toBeLessThanOrEqual(permissions.y);
  expect(permissions.y + permissions.height).toBeLessThanOrEqual(composer.y);
  await card.getByRole("button", { name: "收起详情", exact: true }).click();
  await expect(card.locator(".approval-details")).toHaveCSS("visibility", "hidden");
  const collapsed = (await card.boundingBox())!;
  expect(collapsed.height).toBeLessThanOrEqual(100);
  expect(collapsed.y + collapsed.height).toBeLessThanOrEqual(permissions.y);
  // The context/records bar stays anchored above the composer while the approval card folds.
  expect((await permissionsButton.boundingBox())!.y).toBeCloseTo(permissions.y, 1);
  expect((await page.locator(".composer-surface").boundingBox())!.y).toBeCloseTo(composer.y, 1);
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath(`approval-compact-${theme}-desktop.png`) });
  await card.screenshot({ path: testInfo.outputPath(`approval-compact-${theme}-card.png`) });
  const toggle = card.getByRole("button", { name: "查看详情", exact: true });
  const opening = await toggle.evaluate(async button => {
    const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
    // Capture transitions in the DOM commit's microtask, before a busy renderer
    // can skip past them. Two animation frames can still have zero progress.
    const collapsed = panel.getBoundingClientRect().height;
    await new Promise<void>(resolve => {
      const observer = new MutationObserver(() => {
        if (panel.dataset.state !== "open") return;
        observer.disconnect();
        resolve();
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["data-state"] });
      (button as HTMLButtonElement).click();
    });
    const animations = panel.getAnimations();
    const properties = animations.filter((animation): animation is CSSTransition => animation instanceof CSSTransition).map(animation => animation.transitionProperty);
    try {
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
      }
      const middle = panel.getBoundingClientRect().height;
      for (const animation of animations) animation.finish();
      return { collapsed, middle, expanded: panel.getBoundingClientRect().height, duration: getComputedStyle(panel).transitionDuration, properties };
    } finally {
      for (const animation of animations) animation.finish();
    }
  });
  const details = card.locator(".approval-details");
  await expect(details).toHaveCSS("opacity", "1");
  await expect(code).toBeVisible();
  await expect(code).toHaveText(command);
  if (theme === "dark") {
    expect(opening.properties).toContain("grid-template-rows");
    expect(opening.collapsed).toBe(0);
    expect(opening.middle).toBeGreaterThan(opening.collapsed);
    expect(opening.middle).toBeLessThan(opening.expanded);
    expect(opening.expanded).toBeCloseTo((await details.boundingBox())!.height, 1);
  } else {
    expect(opening.duration).toBe("0s");
    await expect(card).toHaveCSS("animation-name", "none");
  }
  await expect(card.getByRole("button", { name: "收起详情", exact: true })).toHaveAttribute("aria-expanded", "true");
  await page.screenshot({ path: testInfo.outputPath(`approval-expanded-${theme}-desktop.png`) });
  await card.getByRole("button", { name: "收起详情", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveCSS("visibility", "hidden");
  await expect(code).toBeHidden();
  expect((await card.boundingBox())!.height).toBeCloseTo(collapsed.height, 1);
  await expect(card.getByRole("button", { name: "查看详情", exact: true })).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeInViewport();
  await expect(card.getByRole("button", { name: "拒绝", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath(`approval-compact-${theme}-mobile.png`) });
  await card.getByRole("button", { name: "查看详情", exact: true }).click();
  await expect(details).toHaveCSS("opacity", "1");
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeInViewport();
  await expect(card.getByRole("button", { name: "拒绝", exact: true })).toBeInViewport();
  await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
});
}

for (const width of [1440, 390]) test(`long approval commands are shown on arrival and remain complete after folding at ${width}px`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width, height: 960 });
  const command = "# 长脚本🙂\n".repeat(180_000) + "Write-Output 'complete-command-end'";
  expect(Buffer.byteLength(command)).toBeGreaterThan(2 * 1024 * 1024);
  await mockHistory(page, [userMessage, { ...pendingMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
    type: "assistant-tool-message", text: "Review the command",
    tools: [{ toolName: "runTerminalCommand", toolCallId: "long-review", state: "approval-requested", input: { command, binding: { cwd: "D:\\Projects\\ria-demo" } }, approval: { id: "long-review-approval" } }],
  }) }]);
  await page.goto("/chat");
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  const code = card.locator("pre");
  await expect(code).toBeVisible();
  expect(await code.evaluate((element, expected) => element.textContent === expected, command)).toBe(true);
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeInViewport();
  await card.getByRole("button", { name: "收起详情", exact: true }).click();
  await expect(card.locator(".approval-details")).toHaveCSS("visibility", "hidden");
  await expect(code).toHaveCount(1);
  await expect(code).toBeHidden();
  await card.getByRole("button", { name: "查看详情", exact: true }).click();
  await expect(code).toBeVisible();
  expect(await code.evaluate((element, expected) => element.textContent === expected, command)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

for (const width of [1440, 390]) test(`saved long terminal commands remain complete, selectable and scrollable at ${width}px`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.setViewportSize({ width, height: 844 });
  const command = "# 长脚本🙂\n".repeat(180_000) + "Write-Output 'complete-command-end'";
  expect(Buffer.byteLength(command)).toBeGreaterThan(2 * 1024 * 1024);
  const commandHash = createHash("sha256").update(command).digest("hex");
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
    type: "assistant-tool-message", text: "Completed commands",
    tools: [0, 1].map(index => ({ toolName: "runTerminalCommand", toolCallId: `saved-long-${index}`, state: "output-available",
      input: { command, binding: { cwd: "D:\\Projects\\ria-demo" } },
      output: { status: "completed", stdout: "terminal-ready-你好", exitCode: 0 } })),
  }) }]);
  await page.goto("/chat");
  const records = await openExecutionDetails(page);
  // Finished calls start collapsed; open both to read their saved commands.
  for (const call of await records.locator("details[data-call-id]").all()) {
    await expect(call).not.toHaveAttribute("open");
    await call.locator("summary").click();
    await expect(call).toHaveAttribute("open", "");
  }
  const scripts = page.getByLabel("PowerShell 命令", { exact: true });
  await expect(scripts).toHaveCount(2);
  await expect(page.getByLabel("终端输出", { exact: true })).toHaveCount(2);
  const hashes = await scripts.evaluateAll(async nodes => {
    const hash = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    return Promise.all(nodes.map(async node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const selected = selection.toString();
      selection.removeAllRanges();
      return [await hash(node.textContent ?? ""), await hash(selected)];
    }));
  });
  expect(hashes).toEqual([[commandHash, commandHash], [commandHash, commandHash]]);
  await scripts.last().scrollIntoViewIfNeeded();
  await scripts.last().evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(scripts.last().locator("span").last()).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page).toHaveTitle(/RiA/);
  await expect(page.locator("nextjs-portal")).toHaveCount(0);
  await page.screenshot({ path: join(tmpdir(), `ria-saved-command-${width}.png`), animations: "disabled" });
  expect(errors).toEqual([]);
});

test("an unavailable search is shown as skipped in execution details and leaves chat prose free of diagnostics", async ({ page }) => {
  await mockHistory(page, [userMessage, {
    ...assistantMessage,
    content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({ type: "assistant-tool-message", text: "Search could not be completed.", tools: [{ toolName: "webSearch", toolCallId: "skipped-search", state: "output-available", input: { query: "latest release" }, output: { query: "latest release", results: [], skipped: "temporarilyUnavailable" } }] }),
  }]);
  await page.goto("/chat");
  await expect(page.locator("article").last()).not.toContainText("工具详情");
  const details = await openExecutionDetails(page);
  await expect(details.locator('[data-call-id="skipped-search"]').getByText("工具详情：联网搜索 · 已跳过", { exact: true })).toBeVisible();
  await expect(details.getByText(/搜索来源/)).toHaveCount(0);
});

test("execution details summarize the user request and disclose each tool independently", async ({ page }) => {
  await mockHistory(page, [userMessage, {
    ...assistantMessage,
    content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
      type: "assistant-tool-message", text: "A long synthesized answer. ".repeat(80),
      tools: [
        { toolName: "webSearch", toolCallId: "search-one", state: "output-available", input: { query: "latest release", maxResults: 14 }, output: { query: "latest release", results: [{ title: "Release source", url: "https://example.com/release", snippet: "Official release notes" }] } },
        { toolName: "searchKnowledge", toolCallId: "search-two", state: "output-available", input: { query: "release" }, output: { query: "release", total: 0, results: [] } },
      ],
    }),
  }]);
  await page.goto("/chat");
  const details = await openExecutionDetails(page);
  const row = details.locator(".run-record-trigger").first();
  await expect(row).toContainText("Original question");
  await expect(row).not.toContainText("A long synthesized answer");
  const calls = details.getByRole("region", { name: "工具调用", exact: true }).locator("details");
  await expect(calls).toHaveCount(2);
  await expect(calls.locator("summary")).toHaveText([
    "工具详情：知识检索 · 执行完成",
    "工具详情：联网搜索 · 执行完成",
  ]);
  await expect(calls.first()).toHaveAttribute("data-call-id", "search-two");
  await expect(calls.nth(1)).toHaveAttribute("data-call-id", "search-one");
  await calls.first().locator("summary").click();
  await expect(calls.first().getByText("输入参数", { exact: true })).toBeVisible();
  await expect(calls.nth(1)).not.toHaveAttribute("open");
  await calls.nth(1).locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(calls.nth(1).getByText("执行结果", { exact: true })).toBeVisible();
  await expect(calls.first()).toHaveAttribute("open", "");
  await details.getByText(/搜索来源（1）/).click();
  await expect(details.getByRole("link", { name: /Release source/ })).toHaveAttribute("href", "https://example.com/release");
});

test("running step summaries show the newest call first and preserve expanded details when another call arrives", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await mockHistory(page, [userMessage]);
  const steps = [
    { id: "step-one", position: 1, kind: "tool", toolName: "webSearch", state: "done", input: { query: "first search" }, output: { results: [] } },
    { id: "step-two", position: 2, kind: "tool", toolName: "searchKnowledge", state: "done", input: { query: "second search" }, output: { results: [] } },
  ];
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: {
    data: new URL(route.request().url()).searchParams.has("runId") ? null : [{
      id: "running-summary", goal: "Original question", status: "running", startedAt: now,
      steps, budget: { maxSteps: null, maxFailures: null, deadlineMs: null },
    }],
  } }));
  await page.goto("/chat");
  const details = await openExecutionDetails(page);
  const calls = details.getByRole("region", { name: "工具调用", exact: true }).locator("details");
  await expect(calls).toHaveCount(2);
  // A step shown before its message part reads by the tool's name, not its internal id.
  await expect(calls.nth(0)).toContainText("知识检索");
  await expect(calls.nth(1)).toContainText("联网搜索");
  await expect(calls.locator("summary")).toHaveText(["工具详情：知识检索 · 执行完成", "工具详情：联网搜索 · 执行完成"]);
  const secondCall = calls.filter({ has: page.locator("summary").filter({ hasText: "知识检索" }) });
  await secondCall.locator("summary").click();
  await expect(secondCall.locator("pre")).toContainText("second search");
  await expect(secondCall.getByRole("status")).toHaveText("正在等待完整详情；当前显示已保存的步骤摘要。");

  steps.push({ id: "step-three", position: 3, kind: "tool", toolName: "readLocalFile", state: "running", input: { query: "third call" }, output: { results: [] } });
  await expect(calls).toHaveCount(3);
  await expect(calls.nth(0)).toContainText("读取资料文件");
  await expect(calls.nth(1)).toContainText("知识检索");
  await expect(calls.nth(2)).toContainText("联网搜索");
  await expect(secondCall.locator("pre")).toBeVisible();
  await details.screenshot({ path: join(tmpdir(), "ria-execution-newest-first-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(calls.nth(0)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await details.screenshot({ path: join(tmpdir(), "ria-execution-newest-first-mobile.png"), animations: "disabled" });
  expect(errors).toEqual([]);
});

test("a rejected submission preserves the reading position and restores only the draft, even on retry", async ({ page }) => {
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "Earlier paragraph.\n\n".repeat(60) }]);
  const prompt = "继续上次的任务";
  const draft = page.locator("textarea[data-chat-draft]");
  const transcript = page.getByTestId("message-list");
  const send = page.getByRole("button", { name: "发送", exact: true });
  const alert = page.getByRole("alert").filter({ hasText: "请求失败" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/chat");
  await expect(transcript).toContainText("Earlier paragraph.");
  await draft.fill(prompt);
  await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(300);
  await transcript.evaluate(node => {
    node.scrollTop = 160;
    node.addEventListener("scroll", () => { if (node.scrollTop !== 160) node.dataset.movedTo = String(node.scrollTop); });
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/chat", async route => {
      await gate;
      await route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "请求内容无效。" } } });
    }, { times: 1 });
    try {
      const request = page.waitForRequest("**/api/chat");
      await send.click();
      expect((await request).postDataJSON().messages).toHaveLength(3);
      await expect(draft).toHaveValue("");
      expect(await transcript.evaluate(node => node.scrollTop)).toBe(160);
    } finally { release(); }
    await expect(alert).toContainText("请求内容无效");
    await expect(draft).toHaveValue(prompt);
    await expect(transcript.getByText(prompt, { exact: true })).toHaveCount(0);
    await expect(send).toBeEnabled();
    expect(await transcript.evaluate(node => node.scrollTop)).toBe(160);
    expect(await transcript.getAttribute("data-moved-to")).toBeNull();
  }
  await page.reload();
  await expect(transcript).toContainText("Earlier paragraph.");
  await expect(transcript.getByText(prompt, { exact: true })).toHaveCount(0);
  await expect(draft).toHaveValue(prompt);
});

test("reloading while the first conversation is being created keeps its draft", async ({ page }) => {
  await mockHistory(page, []);
  let release!: () => void;
  const pendingCreation = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { data: [] } });
    await pendingCreation;
    await route.abort();
  });
  await page.goto("/chat");
  const draft = page.locator("textarea[data-chat-draft]");
  const prompt = "对话创建完成前写下的第一条消息";
  await draft.fill(prompt);
  try {
    const creating = page.waitForRequest(request => new URL(request.url()).pathname === "/api/conversations" && request.method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await creating;
    await expect(draft).toHaveValue("");
    await page.reload();
    await expect(draft).toHaveValue(prompt);
  } finally { release(); }
});

for (const saved of [true, false]) {
  test(`an unconfirmed submission is reconciled after reload when the server ${saved ? "saved" : "did not save"} it`, async ({ page }) => {
    const history = [userMessage, assistantMessage];
    await mockHistory(page, history);
    const prompt = "网络断开前的问题";
    const draft = page.locator("textarea[data-chat-draft]");
    const transcript = page.getByTestId("message-list");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const posts: string[] = [];
    await page.route("**/api/chat", route => {
      const { id } = route.request().postDataJSON().messages.at(-1);
      posts.push(id);
      if (saved) history.push({ ...userMessage, id: "saved-row", clientMessageId: id, content: prompt });
      return route.abort("connectionreset");
    });
    let online = false;
    const checks: string[] = [];
    await page.route(submissionLookup, route => {
      checks.push(new URL(route.request().url()).pathname.split("/").at(-1)!);
      return online ? route.fulfill({ json: { data: saved } }) : route.abort("connectionreset");
    });
    await page.goto("/chat");
    await draft.fill(prompt);
    await send.click();
    await expect(page.getByRole("alert").filter({ hasText: "无法确认消息是否已保存" })).toBeVisible();
    expect(posts).toHaveLength(1);
    expect(checks).toEqual(posts);
    const unconfirmed = transcript.locator('[data-message-role="user"]').filter({ hasText: prompt });
    await unconfirmed.hover();
    await expect(unconfirmed.locator('[aria-label="删除消息"], [aria-label="编辑消息"]')).toHaveCount(0);
    online = true;
    await page.reload();
    await expect(transcript).toContainText("Original answer");
    await expect(transcript.getByText(prompt, { exact: true })).toHaveCount(saved ? 1 : 0);
    await expect(draft).toHaveValue(saved ? "" : prompt);
    expect(checks).toEqual([posts[0], posts[0]]);
    expect(posts).toHaveLength(1);
  });
}

test("a saved submission survives a first-step stream error without an empty reply in the next request", async ({ page }) => {
  const history = [userMessage, assistantMessage];
  await mockHistory(page, history);
  const prompt = "已经保存的问题";
  const draft = page.locator("textarea[data-chat-draft]");
  const send = page.getByRole("button", { name: "发送", exact: true });
  await page.route("**/api/chat", route => {
    const saved = route.request().postDataJSON().messages.at(-1);
    history.push({ ...userMessage, id: "saved-row", clientMessageId: saved.id, content: prompt });
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
      { type: "data-submission-saved", data: saved.id, transient: true },
      { type: "start", messageId: "empty-answer" },
      { type: "error", errorText: JSON.stringify({ error: { code: "UPSTREAM_FAILED", message: "模型暂时不可用" } }) },
    ]) });
  }, { times: 1 });
  await page.goto("/chat");
  await draft.fill(prompt);
  await send.click();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toContainText("模型暂时不可用");
  await expect(send).toBeVisible();
  await expect(draft).toHaveValue("");
  await expect(page.getByTestId("message-list").getByText(prompt, { exact: true })).toHaveCount(1);
  await page.route("**/api/chat", route => route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
    { type: "start", messageId: "next-answer" }, { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "恢复完成" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: "stop" },
  ]) }));
  await draft.fill("再试一次");
  const next = page.waitForRequest("**/api/chat");
  await send.click();
  const messages = (await next).postDataJSON().messages;
  expect(messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "user", "user"]);
  expect(messages[2].id).toBe(history[2].clientMessageId);
  await expect(page.getByText("恢复完成", { exact: true })).toBeVisible();
});

for (const code of ["RATE_LIMITED", "CONFLICT"]) {
  test(`chat displays a readable ${code} error`, async ({ page }) => {
    await mockHistory(page, [userMessage, assistantMessage]);
    const payload = { error: { code, message: code === "RATE_LIMITED" ? "请求过于频繁" : "Conversation changed", details: { retryAfterSeconds: 30 } } };
    await page.route("**/api/chat", (route) => code === "RATE_LIMITED"
      ? route.fulfill({ status: 429, json: payload })
      : route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([{ type: "error", errorText: JSON.stringify(payload) }]) }));
    await page.goto("/chat");
    await page.getByPlaceholder(/输入你的问题/).fill("Follow-up");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const alert = page.getByRole("alert").filter({ hasText: "请求失败" });
    await expect(alert).toContainText(code === "RATE_LIMITED" ? "30 秒后可重试" : "重新加载会话");
    await expect(alert).not.toContainText('"error"');
  });
}

for (const [fix, button, section, during] of [["apiKeys", "打开 API 密钥", "services", true], ["apiKeys", "打开 API 密钥", "services", false], ["models", "打开模型设置", "models", true]] as const) {
  test(`a failure the user can fix (${fix}, ${during ? "during the answer" : "before it"}) offers the way there`, async ({ page }) => {
    await mockHistory(page, [userMessage, assistantMessage]);
    const payload = { error: { code: "CONFIGURATION_ERROR", message: "OpenRouter 拒绝了 API 密钥，请到“设置 → API 密钥”检查或更换。", details: { fix } } };
    await page.route("**/api/chat", (route) => during
      ? route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([{ type: "error", errorText: JSON.stringify(payload) }]) })
      : route.fulfill({ status: 400, json: payload }));
    await page.goto("/chat");
    await page.getByPlaceholder(/输入你的问题/).fill("Follow-up");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const alert = page.getByRole("alert").filter({ hasText: "请求失败" });
    await expect(alert).toContainText("拒绝了 API 密钥");
    await expect(alert).not.toContainText(".env");
    await alert.getByRole("button", { name: button }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]settings=${section}`));
  });
}

test("a failure with nowhere to fix it offers no settings button", async ({ page }) => {
  await mockHistory(page, [userMessage, assistantMessage]);
  await page.route("**/api/chat", route => route.fulfill({ status: 500, json: { error: { code: "UPSTREAM_FAILED", message: "模型服务暂时不可用，请稍后重试。", details: {} } } }));
  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("Follow-up");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "请求失败" });
  await expect(alert).toContainText("暂时不可用");
  await expect(alert.getByRole("button", { name: /打开/ })).toHaveCount(0);
  // In the composer's width, not a block across the whole row.
  const [box, composer] = await Promise.all([alert.boundingBox(), page.locator(".composer-surface").boundingBox()]);
  expect(box!.width).toBeLessThanOrEqual(composer!.width + 1);
  await page.screenshot({ path: test.info().outputPath("chat-error.png"), animations: "disabled" });
  await alert.getByRole("button", { name: "关闭提示", exact: true }).click();
  await expect(alert).toHaveCount(0);
});

for (const approved of [true, false]) {
  test(`reloaded tool approval ${approved ? "acceptance" : "denial"} sends one continuation`, async ({ page }) => {
    await mockHistory(page, [userMessage, pendingMessage]);
    let calls = 0;
    await page.route("**/api/chat", async (route) => {
      calls += 1;
      const body = route.request().postDataJSON();
      expect(body.messages.at(-1).parts.find((part: { type: string }) => part.type === "tool-createTask").approval).toEqual({ id: "approval-1", approved, ...(!approved ? { reason: "用户拒绝" } : {}) });
      await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
        { type: "start", messageId: "pending-1" },
        { type: approved ? "tool-output-available" : "tool-output-denied", toolCallId: "call-1", ...(approved ? { output: { taskId: "task-1" } } : {}) },
        { type: "text-start", id: "answer" },
        { type: "text-delta", id: "answer", delta: "Approval handled" },
        { type: "text-end", id: "answer" },
        { type: "finish", finishReason: "stop" },
      ]) });
    });
    await page.goto("/chat");
    await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
    await expect(page.locator("article").last()).not.toContainText("工具详情");
    await expect(page.getByRole("region", { name: "操作审批", exact: true })).toBeVisible();
    await page.getByRole("region", { name: "操作审批", exact: true }).getByRole("button", { name: "查看详情", exact: true }).click();
    await expect(page.getByLabel("待审批参数", { exact: true })).toContainText("Task");
    await expect(page.getByRole("status").filter({ hasText: "操作尚未执行" })).toBeVisible();
    await page.getByRole("button", { name: approved ? "批准" : "拒绝", exact: true }).click();
    await expect.poll(() => calls).toBe(1);
    await expect(page.locator("article").last().getByText(/Approval handled/)).toBeVisible();
    await expect(page.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
    await expect(page.locator(".chat-dock").getByText("查看执行详情", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "操作审批", exact: true })).toHaveCount(0);
    expect(calls).toBe(1);
  });
}

test("linked run summaries and tool details render as one request instead of duplicate rows", async ({ page }) => {
  const linked = { ...assistantMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({ type: "assistant-tool-message", text: "File read", tools: [{ toolName: "readLocalFile", toolCallId: "old-read", state: "output-available", input: { path: "notes.txt" }, output: { content: "Saved file details" } }] }) };
  await mockHistory(page, [userMessage, linked]);
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: { data: [{ id: "old-run", messageId: "assistant-1", goal: "Original question", status: "succeeded", steps: [], budget: { maxSteps: 8, maxFailures: 2, deadlineMs: 120000 } }] } }));
  await page.goto("/chat");
  const details = await openExecutionDetails(page);
  await expect(details.locator(".run-record-trigger")).toHaveCount(1);
  const call = details.locator('[data-call-id="old-read"]');
  await call.getByText("工具详情：读取资料文件 · 执行完成", { exact: true }).click();
  await expect(call.getByText("Saved file details", { exact: false })).toBeVisible();
});

test("the approval card advances one decision at a time without opening execution records", async ({ page }) => {
  const payload = JSON.parse(pendingMessage.content.slice("__ASSISTANT_TOOL_MESSAGE__:".length));
  payload.tools.push({ ...payload.tools[0], toolCallId: "call-2", input: { title: "Second task" }, approval: { id: "approval-2" } });
  await mockHistory(page, [userMessage, { ...pendingMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify(payload) }]);
  let calls = 0;
  await page.route("**/api/chat", route => { calls++; return route.abort(); });
  await page.goto("/chat");
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card.getByText("还有 1 项", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "批准", exact: true }).dblclick();
  await expect(card.getByRole("button", { name: "查看详情", exact: true })).toHaveAttribute("aria-expanded", "false");
  await card.getByRole("button", { name: "查看详情", exact: true }).click();
  await expect(card.getByLabel("待审批参数", { exact: true })).toContainText("Second task");
  expect(calls).toBe(0);
  await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
});

test("saving an edited user message regenerates from the edited text", async ({ page }) => {
  const history = [userMessage, assistantMessage];
  await mockHistory(page, history);
  let saved = false;
  await page.route("**/api/conversations/*/messages/user-1", async (route) => {
    expect(route.request().method()).toBe("PATCH");
    expect(route.request().postDataJSON().content).toBe("Edited question");
    expect(route.request().postDataJSON().expectedTailId).toBe("assistant-1");
    saved = true;
    history[0] = { ...userMessage, content: "Edited question" };
    await route.fulfill({ json: { data: { ...userMessage, content: "Edited question" }, historyRevision: 7 } });
  });
  await page.route("**/api/chat", async (route) => {
    const body = route.request().postDataJSON();
    expect(saved).toBe(true);
    expect(body.trigger).toBe("regenerate-message");
    expect(body.expectedEdit).toEqual({ historyRevision: 7, tailId: "assistant-1" });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].parts[0].text).toBe("Edited question");
    history[1] = { ...assistantMessage, id: "row-replacement", clientMessageId: "replacement", content: "New answer" };
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
      { type: "start", messageId: "replacement" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "New answer" },
      { type: "text-end", id: "answer" },
      { type: "finish", finishReason: "stop" },
    ]) });
  });
  await page.goto("/chat");
  await page.getByText("Original question", { exact: true }).hover();
  await page.getByRole("button", { name: "编辑消息" }).click();
  const editor = page.locator("article textarea");
  await editor.fill("Edited question");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("New answer", { exact: true })).toBeVisible();
  await expect(page.getByText("Original answer", { exact: true })).toHaveCount(0);
});

test("a pending approval holds automatic sends through a refused decision and delayed history", async ({ page }) => {
  await mockHistory(page, [userMessage, pendingMessage]);
  await page.addInitScript(() => localStorage.setItem("ria.chat.queue", JSON.stringify({
    "chat-actions": [{ id: "later", text: "Not an approval", attachments: [] }],
  })));
  const requests: string[] = [];
  await page.route("**/api/chat", async route => {
    requests.push(route.request().postDataJSON().messages.at(-1).id);
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "Review again", details: { approvalRetained: true } } } });
  });
  await page.goto("/chat");
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await expect(approve).toBeEnabled();
  const actions = page.locator('[data-message-id="pending-1"] :is([aria-label="删除消息"], [aria-label="重新生成"])');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/*/messages", async route => {
    await gate;
    await route.fallback();
  });
  const reread = page.waitForRequest("**/api/conversations/*/messages");
  try {
    await approve.click();
    await reread;
    await expect(approve).toHaveCount(0);
    await expect(actions).toHaveCount(0);
    expect(requests).toEqual(["pending-1"]);
  } finally { release(); }
  await expect(approve).toBeEnabled();
  await expect(actions).toHaveCount(0);
  expect(requests).toEqual(["pending-1"]);
});

for (const via of ["button", "focus"]) test(`a failed approval refresh can recover in place via ${via} without repeating the decision`, async ({ page }) => {
  await mockHistory(page, [userMessage, pendingMessage]);
  let decisions = 0;
  await page.route("**/api/chat", async route => {
    decisions++;
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT", details: { approvalRetained: true } } } });
  });
  await page.goto("/chat");
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await expect(approve).toBeEnabled();
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("Keep this draft");
  let reads = 0;
  await page.route("**/api/conversations/*/messages", route => ++reads === 1
    ? route.fulfill({ status: 503, json: { error: { message: "History offline" } } }) : route.fallback());
  await approve.click();
  const retry = page.getByRole("button", { name: "重新加载会话", exact: true });
  await expect(retry).toBeVisible();
  await expect(page.locator('[data-message-id="pending-1"] [aria-label="删除消息"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  if (via === "button") await retry.click();
  else await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(approve).toBeEnabled();
  await expect(retry).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this draft");
  expect(decisions).toBe(1);
  expect(reads).toBe(2);
});

test("failed regeneration restores saved history before another message can use it", async ({ page }) => {
  const history = [userMessage, assistantMessage];
  await mockHistory(page, history);
  let regenerated = false, submitted = false;
  await page.route("**/api/chat", async route => {
    const body = route.request().postDataJSON();
    if (body.trigger === "regenerate-message") {
      regenerated = true;
      await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
        { type: "start", messageId: "filtered" },
        { type: "text-start", id: "answer" },
        { type: "text-delta", id: "answer", delta: "Uncommitted fragment" },
        { type: "text-end", id: "answer" },
        { type: "finish", finishReason: "content-filter" },
      ]) });
      return;
    }
    submitted = true;
    expect(body.messages.slice(0, -1).map((message: { id: string }) => message.id)).toEqual(["user-1", "assistant-1"]);
    const id = body.messages.at(-1).id;
    history.push({ ...userMessage, id: "row-follow-up", clientMessageId: id, content: "Follow-up" });
    history.push({ ...assistantMessage, id: "row-follow-answer", clientMessageId: "follow-answer", content: "Follow-up answer" });
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
      { type: "data-submission-saved", data: id, transient: true },
      { type: "start", messageId: "follow-answer" },
      { type: "text-start", id: "answer" }, { type: "text-delta", id: "answer", delta: "Follow-up answer" },
      { type: "text-end", id: "answer" }, { type: "finish", finishReason: "stop" },
    ]) });
  });
  await page.goto("/chat");
  await page.getByText("Original answer", { exact: true }).hover();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/*/messages", async route => {
    await gate;
    await route.fallback();
  });
  const refresh = page.waitForRequest("**/api/conversations/*/messages");
  try {
    await page.getByRole("button", { name: "重新生成" }).click();
    await expect.poll(() => regenerated).toBe(true);
    await refresh;
    await expect(page.getByText("Uncommitted fragment", { exact: true })).toBeVisible();
    await expect(page.locator('article [aria-label="删除消息"]')).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByText("Original answer", { exact: true })).toBeVisible();
  await expect(page.locator('article [aria-label="删除消息"]')).toHaveCount(2);
  await expect(page.getByText("Uncommitted fragment", { exact: true })).toHaveCount(0);
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("Follow-up");
  await draft.press("Enter");
  await expect(page.getByText("Follow-up answer", { exact: true })).toBeVisible();
  expect(submitted).toBe(true);
});

for (const duringInput of [false, true]) test(`a conflicting edit remains in the editor and retries independently of the other window (during input=${duringInput})`, async ({ page, context }) => {
  const history = [userMessage, assistantMessage, { ...userMessage, id: "row-u2", clientMessageId: "user-2", content: "Later question" }];
  await mockHistory(page, history);
  const sent: string[] = [];
  await page.route("**/api/chat", async route => {
    const message = route.request().postDataJSON().messages.at(-1);
    sent.push(message.id);
    if (sent.length === 1) {
      await route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "暂时不可用" } } });
      return;
    }
    expect(message.parts[0].text).toBe("Local edit");
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
      body: streamBody([{ type: "data-submission-saved", data: message.id, transient: true }, { type: "finish", finishReason: "stop" }]) });
  });
  await page.goto("/chat");
  const original = page.locator('[data-message-id="user-1"]');
  await original.hover();
  await original.getByRole("button", { name: "编辑消息" }).click();
  const editor = original.locator("textarea");
  const resend = original.getByRole("button", { name: "重新发送", exact: true });
  await editor.fill("Initial edit");
  await resend.click();
  const held = () => page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.queue") ?? "{}")["chat-actions"] ?? []);
  await expect.poll(held).toEqual([expect.objectContaining({ text: "Initial edit", held: "failed" })]);
  const localEdit = "Local edit  ";
  if (!duringInput) await editor.fill(localEdit);
  const other = await context.newPage();
  try {
    await mockHistory(other, history);
    await other.goto("/chat");
    await other.evaluate(() => {
      const queues = JSON.parse(localStorage.getItem("ria.chat.queue")!);
      queues["chat-actions"][0].text = "Other edit";
      localStorage.setItem("ria.chat.queue", JSON.stringify(queues));
    });
  } finally { await other.close(); }
  if (duringInput) await editor.fill(localEdit);
  else await resend.click();
  await expect(page.getByText(/其他窗口已修改或移走/)).toBeVisible();
  await expect(editor).toHaveValue(localEdit);
  expect(sent).toHaveLength(1);
  const recovered = await held();
  expect(recovered).toEqual([expect.objectContaining({ held: "failed", text: localEdit }),
    expect.objectContaining({ held: "failed", text: "Other edit", id: sent[0] })]);
  expect(recovered[0].id).not.toBe(sent[0]);
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "ria.chat.queue") {
        Storage.prototype.setItem = write;
        throw new DOMException("Interrupted retirement", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await resend.click();
  await expect.poll(held).toEqual([recovered[1]]);
  await expect(editor).toHaveCount(0);
  expect(sent).toEqual([recovered[1].id, recovered[0].id]);
});

test("editing a message with later turns under it sends it again at the end and changes nothing above", async ({ page }) => {
  const later: HistoryMessage = { id: "row-u2", clientMessageId: "user-2", role: "user", content: "Later question", createdAt: now };
  const laterAnswer: HistoryMessage = { id: "row-a2", clientMessageId: "assistant-2", role: "assistant", content: "Later answer", createdAt: now };
  const history = [userMessage, assistantMessage, later, laterAnswer];
  await mockHistory(page, history);
  let rewrites = 0, sends = 0;
  await page.route("**/api/conversations/*/messages/user-1", async route => { rewrites++; await route.fulfill({ status: 500, json: {} }); });
  let failNext = true;
  let retryId = "";
  await page.route("**/api/chat", async route => {
    sends++;
    const body = route.request().postDataJSON();
    expect(body.trigger).toBe("submit-message");
    expect(body.messages.at(-1).parts[0].text).toBe(failNext ? "Edited question" : "Edited question revised");
    expect(body.messages.at(-1).id).not.toBe("user-1");
    expect(body.messages.map((message: { id: string }) => message.id).slice(0, 2)).toEqual(["user-1", "assistant-1"]);
    if (failNext) { retryId = body.messages.at(-1).id; failNext = false; await route.fulfill({ status: 500, json: { error: { code: "UPSTREAM_FAILED", message: "暂时不可用", details: {} } } }); return; }
    expect(body.messages.at(-1).id).toBe(retryId);
    history.push({ ...userMessage, id: "row-resent-user", clientMessageId: retryId, content: "Edited question revised" });
    history.push({ ...assistantMessage, id: "row-resent", clientMessageId: "resent", content: "Resent answer" });
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: streamBody([
      { type: "data-submission-saved", data: retryId, transient: true },
      { type: "start", messageId: "resent" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "Resent answer" },
      { type: "text-end", id: "answer" },
      { type: "finish", finishReason: "stop" },
    ]) });
  });
  await page.goto("/chat");
  await page.getByText("Original question", { exact: true }).hover();
  await page.locator('[data-message-id="user-1"]').getByRole("button", { name: "编辑消息" }).click();
  const original = page.locator('[data-message-id="user-1"]');
  await original.locator("textarea").fill("Edited question");
  // The button says what will happen, since it is not saving over the message.
  await expect(original.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
  await original.getByRole("button", { name: "重新发送", exact: true }).click();
  // A failed send gives the edit back rather than losing it.
  await expect(original.locator("textarea")).toHaveValue("Edited question");
  await expect.poll(() => retryId).not.toBe("");
  const held = () => page.evaluate(() => (JSON.parse(localStorage.getItem("ria.chat.queue") ?? "{}") as Record<string, { id: string; text: string; held?: string }[]>)["chat-actions"] ?? []);
  await expect.poll(held).toEqual([expect.objectContaining({ id: retryId, text: "Edited question", held: "failed" })]);
  await original.locator("textarea").fill("Edited question revised");
  await expect.poll(held).toEqual([expect.objectContaining({ id: retryId, text: "Edited question revised", held: "failed" })]);
  await original.getByRole("button", { name: "重新发送", exact: true }).click();
  await expect(page.getByText("Resent answer", { exact: true })).toBeVisible();
  expect(rewrites).toBe(0);
  expect(sends).toBe(2);
  await expect(page.getByText("Original question", { exact: true })).toBeVisible();
  await expect(page.getByText("Original answer", { exact: true })).toBeVisible();
  await expect(page.getByText("Later question", { exact: true })).toBeVisible();
  await expect(page.getByText("Later answer", { exact: true })).toBeVisible();
  // At the very end, below everything that was already there.
  const order = await page.locator("[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-role")));
  expect(order.at(-1)).toBe("assistant");
  await expect(page.locator('[data-message-role="user"]').last()).toContainText("Edited question revised");
  await expect.poll(held).toEqual([]);
});

for (const width of [1440, 390]) {
  test(`user messages omit the role row and reveal actions below the bottom right corner at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockHistory(page, [userMessage, assistantMessage]);
    await page.goto("/chat");
    const bubble = page.locator('[data-message-id="user-1"] article');
    const actions = bubble.locator(".message-actions");
    await expect(bubble).toContainText("Original question");
    await expect(bubble.locator(".label-mono")).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect(actions).toHaveCSS("opacity", "0");
    const before = (await bubble.boundingBox())!;
    await bubble.hover();
    await expect(actions).toHaveCSS("opacity", "1");
    const controls = (await actions.boundingBox())!;
    expect(controls.y).toBeGreaterThanOrEqual(before.y + before.height);
    expect(controls.x + controls.width).toBeCloseTo(before.x + before.width, 0);
    expect(await bubble.boundingBox()).toEqual(before);
    const edit = bubble.getByRole("button", { name: "编辑消息", exact: true });
    await edit.focus(); await page.mouse.move(0, 0);
    await expect(actions).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect(bubble.locator("textarea")).toHaveValue("Original question");
    await bubble.getByRole("button", { name: "取消", exact: true }).click();
    await expect(bubble.locator("textarea")).toHaveCount(0);
    // Re-open and verify Escape and clicking empty space outside both cancel editing.
    await bubble.hover();
    await bubble.getByRole("button", { name: "编辑消息", exact: true }).click();
    await expect(bubble.locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(bubble.locator("textarea")).toHaveCount(0);
    await bubble.hover();
    await bubble.getByRole("button", { name: "编辑消息", exact: true }).click();
    const editor = bubble.locator("textarea");
    await editor.fill("Unsaved replacement");
    await page.getByText("Original answer", { exact: true }).click();
    await expect(editor).toHaveValue("Unsaved replacement");
    await page.getByRole("button", { name: /选择工作区|工作区：/ }).first().click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(editor).toHaveValue("Unsaved replacement");
    const list = page.getByTestId("message-list");
    const listBox = (await list.boundingBox())!;
    await list.click({ position: { x: listBox.width / 2, y: 8 } });
    await expect(editor).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

const searchAndEdit = [
  { type: "tool-input-available", toolCallId: "lookup", toolName: "webSearch", input: { query: "notes" } },
  { type: "tool-output-available", toolCallId: "lookup", output: { results: [{ title: "Documentation", url: "https://example.org/notes" }] } },
  { type: "tool-input-available", toolCallId: "write", toolName: "editProjectFile", input: { path: "changes.md" } },
  { type: "tool-output-available", toolCallId: "write", output: { grantId: "project", cwd: "project", fileChanges: {
    complete: true, files: [{ path: "changes.md", kind: "created", before: null, after: { bytes: 42 } }],
  } } },
];

test("a saved approval response alone does not resume the turn or replay result animations", async ({ page }) => {
  const tools = [
    { toolCallId: "search", toolName: "webSearch", state: "output-available", input: {}, output: searchAndEdit[1].output },
    { toolCallId: "edit", toolName: "editProjectFile", state: "output-available", input: {}, output: searchAndEdit[3].output },
    { toolCallId: "task", toolName: "createTask", state: "approval-responded", input: {}, approval: { id: "past", approved: true } },
  ];
  await mockHistory(page, [userMessage, { ...assistantMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
    type: "assistant-tool-message", text: "Saved reply", tools,
  }) }]);
  await page.goto("/chat");
  const row = page.locator('[data-message-id="assistant-1"]');
  await expect(row.locator(".answer-sources, .edited-files")).toHaveCount(2);
  await expect(row.locator(".tool-activity, .reply-pending")).toHaveCount(0);
  await expect(row.locator('[aria-label="删除消息"], [aria-label="重新生成"]')).toHaveCount(2);
  await expect(row.locator(".answer-edits")).toHaveCSS("animation-name", "none");
});

test("loading older messages and manual compaction keep the mounted results of a finished reply", async ({ page }) => {
  const history = [userMessage, { ...assistantMessage, content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({
    type: "assistant-tool-message", text: "Saved reply", tools: [
      { toolCallId: "search", toolName: "webSearch", state: "output-available", input: {}, output: searchAndEdit[1].output },
      { toolCallId: "edit", toolName: "editProjectFile", state: "output-available", input: {}, output: searchAndEdit[3].output },
    ],
  }) }];
  await mockHistory(page, history);
  await page.unroute("**/api/tools?*");
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: history, pageInfo: { nextCursor: "before" } } }));
  await page.goto("/chat");
  const row = page.locator('[data-message-id="assistant-1"]');
  const card = await row.locator(".edited-files").elementHandle();
  const sources = await row.locator(".answer-sources").elementHandle();
  const intact = async (compacting = false) => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const element of [card, sources]) {
      expect(await element.evaluate(node => node.isConnected && node.getBoundingClientRect().height > 0)).toBe(true);
    }
    await expect(page.locator(".chat-jump-latest")).toHaveCount(0);
    if (compacting) await expect(page.locator(".reply-pending")).toHaveText("正在整理上下文…");
    else await expect(page.locator(".reply-pending")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  };
  for (const older of [true, false]) {
    const url = older ? "**/api/conversations/*/messages?*" : "**/api/tools/run";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(url, async route => {
      await gate;
      await route.fulfill({ json: { data: older
        ? [{ ...userMessage, id: "earlier", clientMessageId: "earlier", content: "Earlier question" }]
        : { status: "nothing", freedTokens: 0 } } });
    });
    if (!older) await chooseFromSlashMenu(page, "压缩上下文");
    const request = page.waitForRequest(url);
    try {
      await page.getByRole("button", { name: older ? "加载更早消息" : "开始整理", exact: true }).click();
      await request;
      await intact(!older);
    } finally { release(); }
    await expect(page.getByText(older ? "Earlier question" : "暂时无需压缩", { exact: true })).toBeVisible();
    await intact();
  }
});

test("a reply delivered in one batch animates its results when the submitted prompt was on screen", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mockHistory(page, [userMessage, assistantMessage]);
  await controlledChatStream(page);
  await page.goto("/chat");
  await expect(page.getByTestId("message-list")).toContainText("Original answer");
  await page.locator("textarea[data-chat-draft]").fill("Quick update");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".reply-pending")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  await page.evaluate(parts => {
    document.addEventListener("animationstart", event => {
      if (event.target instanceof Element && event.target.matches(".answer-sources, .answer-edits")) {
        event.target.setAttribute("data-entered", event.animationName);
      }
    });
    (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: "start", messageId: "quick" }, ...parts,
      { type: "text-start", id: "answer" }, { type: "text-delta", id: "answer", delta: "Done." }, { type: "text-end", id: "answer" },
      { type: "finish", finishReason: "stop" },
    ], true);
  }, searchAndEdit);
  await expect(page.locator('[data-message-id="quick"] [data-entered="answer-result-in"]')).toHaveCount(2);
});

for (const reduced of [false, true]) test(`replay metadata never reopens the summary and results enter once (reduced=${reduced})`, async ({ page }) => {
  await page.setViewportSize({ width: reduced ? 390 : 1100, height: 800 });
  await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
  await mockHistory(page, [userMessage, assistantMessage]);
  await controlledChatStream(page);
  await page.goto("/chat");
  const panel = page.getByTestId("message-list");
  await expect(panel).toContainText("Original answer");
  await page.locator("textarea[data-chat-draft]").fill("Update notes");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  const emit = (chunks: object[]) => page.evaluate(parts => (window as unknown as StreamWindow).approvalStream.emit(0, parts), chunks);
  const row = page.locator('[data-message-id="notes"]');
  const destructive = row.locator('[aria-label="删除消息"], [aria-label="重新生成"]');
  const question = panel.locator('[data-message-role="user"]').last();
  await expect(question.locator('[aria-label="删除消息"], [aria-label="编辑消息"]')).toHaveCount(0);
  await emit([{ type: "start", messageId: "notes" }, { type: "start-step" },
    { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "Consider the changes.\n".repeat(15) },
    { type: "reasoning-end", id: "r" }, ...searchAndEdit, { type: "finish-step" }]);
  const summary = row.locator(".message-reasoning");
  await expect(summary).toHaveAttribute("open", "");
  await expect(row.locator(".tool-activity")).toBeVisible();
  await row.hover();
  await expect(destructive).toHaveCount(0);
  await expect(panel.locator('[data-message-id="assistant-1"] [aria-label="删除消息"]')).toHaveCount(1);
  await emit([{ type: "start-step" }, { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "Updated notes.\n\n".repeat(45) }]);
  await expect(summary).not.toHaveAttribute("open", "");
  await expect(row.locator(".tool-activity")).toHaveCount(0);
  const copy = row.getByRole("button", { name: "复制这条回答", exact: true });
  await copy.focus();
  await expect(copy).toBeFocused();
  await expect(destructive).toHaveCount(0);
  await row.evaluate(node => {
    const summary = node.querySelector("details.message-reasoning")!;
    new MutationObserver(entries => {
      if (entries.some(entry => entry.target === summary || node.querySelector(".tool-activity"))) node.setAttribute("data-reopened", "");
    }).observe(node, { attributes: true, attributeFilter: ["open", "data-folding"], childList: true, subtree: true });
  });
  await emit([{ type: "text-end", id: "t" }, { type: "reasoning-start", id: "replay" },
    { type: "reasoning-delta", id: "replay", delta: "  " }, { type: "reasoning-end", id: "replay" },
    { type: "message-metadata", messageMetadata: { thinking: { kind: "summary", durationMs: 12000 } } }]);
  await expect(summary.locator("summary")).toContainText("思考摘要");
  await expect(summary).not.toHaveAttribute("open", "");
  await expect(row.locator(".edited-files, .answer-sources")).toHaveCount(0);
  await expect(destructive).toHaveCount(0);
  const frames = await row.evaluate(async node => {
    (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: "finish-step" }, { type: "finish", finishReason: "stop", messageMetadata: { usage: { totalTokens: 100 } } },
    ], true);
    const heights: number[][] = [];
    for (let i = 0; i < 90; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const edits = node.querySelector(".answer-edits"), sources = node.querySelector(".answer-sources");
      if (!edits || !sources) continue;
      heights.push([edits.getBoundingClientRect().height, sources.getBoundingClientRect().height]);
      if (!edits.getAnimations().length && !sources.getAnimations().length) break;
    }
    return heights;
  });
  await expect(row).not.toHaveAttribute("data-reopened", "");
  await expect(row.locator(".edited-files")).toContainText("changes.md");
  await expect(row.locator(".answer-sources")).toContainText("Documentation");
  await expect(destructive).toHaveCount(2);
  expect(frames.length).toBeGreaterThan(0);
  for (const index of [0, 1]) {
    const final = frames.at(-1)![index];
    expect(final).toBeGreaterThan(10);
    expect(frames.some(frame => frame[index] > 0 && frame[index] < final - 1)).toBe(!reduced);
  }
  await expect.poll(() => panel.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
  await panel.evaluate(node => { node.scrollTop = 0; });
  await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBe(0);
  const card = await row.locator(".edited-files").elementHandle();
  let release!: () => void;
  const upload = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/media/upload", async route => {
    await upload;
    await route.fulfill({ json: { data: [] } });
  });
  const file = page.getByLabel("选择要上传的附件", { exact: true });
  try {
    await file.setInputFiles({ name: "next.png", mimeType: "image/png", buffer: testPng });
    await expect(file).toBeDisabled();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
    expect(await card.evaluate(node => node.isConnected)).toBe(true);
    await expect(row.locator(".answer-sources")).toBeVisible();
  } finally { release(); }
  await expect(file).toBeEnabled();
  await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await card.evaluate(node => node.isConnected)).toBe(true);
  await expect(page.locator(".chat-jump-latest")).toHaveCount(0);
  expect(await panel.evaluate(node => node.scrollTop)).toBe(0);
});

test("an approval keeps the current plan live and only the terminal reply exposes results and actions", async ({ page }) => {
  await mockHistory(page, [userMessage, assistantMessage]);
  await controlledChatStream(page);
  await page.goto("/chat");
  await expect(page.getByTestId("message-list")).toContainText("Original answer");
  await page.locator("textarea[data-chat-draft]").fill("Prepare notes before creating a task");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  await page.evaluate(parts => (window as unknown as StreamWindow).approvalStream.emit(0, [
    { type: "start", messageId: "planned" },
    { type: "tool-input-available", toolCallId: "plan", toolName: "updatePlan", input: { items: [{ content: "Create task", status: "in_progress" }] } },
    { type: "tool-output-available", toolCallId: "plan", output: { completed: 0, total: 1, current: "Create task" } },
    ...parts,
    { type: "tool-input-available", toolCallId: "task", toolName: "createTask", input: { title: "Check notes" } },
    { type: "tool-approval-request", toolCallId: "task", approvalId: "decision" },
    { type: "finish", finishReason: "tool-calls" },
  ], true), searchAndEdit);
  const row = page.locator('[data-message-id="planned"]');
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  const approve = card.getByRole("button", { name: "批准", exact: true });
  await expect(approve).toBeEnabled();
  await expect(row.locator(".task-plan")).toBeVisible();
  await expect(row.locator(".task-plan")).toContainText("Create task");
  const strip = page.locator(".plan-strip");
  await expect(strip).toBeVisible();
  await expect(row.locator('.answer-sources, .edited-files, [aria-label="删除消息"], [aria-label="重新生成"]')).toHaveCount(0);
  await approve.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(2);
  await expect(strip).toBeVisible();
  await expect(row.locator(".answer-sources, .edited-files")).toHaveCount(0);
  await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(1, [
    { type: "start", messageId: "planned" },
    { type: "tool-output-available", toolCallId: "task", output: { taskId: "created" } },
    { type: "finish", finishReason: "stop" },
  ], true));
  await expect(strip).toBeHidden();
  await expect(row.locator(".task-plan")).toBeHidden();
  await expect(row.locator(".answer-sources, .edited-files")).toHaveCount(2);
  await expect(row.locator('[aria-label="删除消息"], [aria-label="重新生成"]')).toHaveCount(2);
  // A checklist without final prose used to reopen whenever the page got busy.
  let release!: () => void;
  const upload = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/media/upload", async route => {
    await upload;
    await route.fulfill({ json: { data: [] } });
  });
  const file = page.getByLabel("选择要上传的附件", { exact: true });
  try {
    await file.setInputFiles({ name: "next.png", mimeType: "image/png", buffer: testPng });
    await expect(file).toBeDisabled();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
    await expect(page.locator(".reveal").filter({ has: strip })).toHaveAttribute("data-state", "closed");
    await expect(row.locator(".answer-sources, .edited-files")).toHaveCount(2);
  } finally { release(); }
  await expect(file).toBeEnabled();
});

// A stopped response has no finish reason. The session reads back the saved
// turn, so history must include the same question, partial text and tool results.
async function mockToolTurn(page: Page) {
  const history = [userMessage, assistantMessage];
  await mockHistory(page, history);
  await controlledChatStream(page);
  const events: UIMessageChunk[] = [];
  return async (chunks: object[], end = false) => {
    events.push(...chunks as UIMessageChunk[]);
    if (end && events.some(chunk => chunk.type === "abort")) {
      const request = await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests[0]) as { messages: UIMessage[] };
      const question = request.messages.at(-1)!;
      const stream = new ReadableStream<UIMessageChunk>({ start(controller) {
        for (const event of events) controller.enqueue(event);
        controller.close();
      } });
      let reply: UIMessage | undefined;
      for await (const message of readUIMessageStream({ stream })) reply = message;
      if (!reply) throw new Error("Expected a partial tool reply");
      const tools = reply.parts.flatMap(part => "toolCallId" in part && part.type !== "dynamic-tool" && part.state === "output-available"
        ? [{ toolCallId: part.toolCallId, toolName: part.type.slice(5), state: part.state, input: part.input, output: part.output }] : []);
      history.push(
        { ...userMessage, id: "row-question", clientMessageId: question.id, content: getTextFromUIMessage(question) },
        { ...assistantMessage, id: "row-stopped", clientMessageId: reply.id, status: "error",
          content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", tools,
            completion: { delivery: "stopped", reason: "stopped-by-user" },
            text: getTextFromUIMessage(reply), reasoning: getReasoningFromUIMessage(reply), steps: stepsOfMessage(reply.parts) }) },
      );
    }
    await page.evaluate(({ chunks, end }) => (window as unknown as StreamWindow).approvalStream.emit(0, chunks, end), { chunks, end });
  };
}

for (const { reduced, interrupted } of [
  { reduced: false, interrupted: false },
  { reduced: true, interrupted: false },
  { reduced: false, interrupted: true },
]) test(`tool activity stays bounded and preserves the reading position when the answer ends (reduced=${reduced}, interrupted=${interrupted})`, async ({ page }) => {
  await page.setViewportSize({ width: reduced ? 390 : 1100, height: 800 });
  await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
  const emit = await mockToolTurn(page);
  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("Prepare the folders");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  const row = page.locator('[data-message-id="folders"]');
  const activity = row.locator(".tool-activity");
  const batch = (i: number) => [
    { type: "tool-input-available", toolName: "organizeProjectFile", toolCallId: String(i), input: { operation: "mkdir", path: "private/" + i } },
    { type: "tool-output-available", toolCallId: String(i), output: { status: "done", items: [{ path: "private/" + i, outcome: "written" }] } },
  ];
  await emit([{ type: "start", messageId: "folders" }, { type: "start-step" },
    ...(!reduced ? [{ type: "reasoning-start", id: "reason" }, { type: "reasoning-delta", id: "reason", delta: "Plan" }, { type: "reasoning-end", id: "reason" }] : []),
    ...batch(0)]);
  await expect(activity.locator("p")).toHaveCount(1);
  await expect(activity).toContainText("已创建 1 个目录");
  if (!reduced) {
    await expect(row.locator(".message-reasoning + .tool-activity")).toBeVisible();
    const summary = row.locator(".message-reasoning-summary");
    await summary.click();
    await expect(row.locator(".message-reasoning")).not.toHaveAttribute("open", "");
    await expect(activity).toBeVisible();
    if (!interrupted) {
      await summary.click();
      await expect(row.locator(".message-reasoning[data-folding]")).toHaveCount(0);
    }
  }
  await emit([...Array.from({ length: 23 }, (_, i) => batch(i + 1)).flat(),
    { type: "tool-input-available", toolName: "searchProjectFiles", toolCallId: "search", input: {} },
    { type: "tool-output-available", toolCallId: "search", output: {} },
    { type: "tool-input-available", toolName: "readProjectFile", toolCallId: "read", input: { path: "private/README.md" } }]);
  await expect(activity.locator("p")).toHaveCount(3);
  await expect(activity).toContainText("已创建 24 个目录");
  await expect(activity.locator("[data-active]")).toHaveText(/README.md/);
  const active = activity.locator("[data-active]");
  await expect(active.locator("span")).toHaveCSS("animation-name", reduced ? "none" : "thinking-light");
  expect(await active.evaluate(node => getComputedStyle(node, "::before").animationName)).toBe(reduced ? "none" : "tool-pulse");
  await expect(activity.locator("p:not([data-active]) span").first()).toHaveCSS("animation-name", "none");
  await expect(activity).toContainText("23/");
  await expect(activity).not.toContainText("✓");
  await expect(row).not.toContainText(/已执行|private/);
  await row.evaluate(node => {
    const observer = new MutationObserver(() => {
      const tools = node.querySelector(".tool-activity[data-closing]");
      if (!tools) return;
      node.setAttribute("data-exit-state", getComputedStyle(tools).animationPlayState);
      observer.disconnect();
    });
    observer.observe(node, { subtree: true, attributes: true, attributeFilter: ["data-closing"] });
  });
  await emit([{ type: "tool-output-available", toolCallId: "read", output: {} }, { type: "finish-step" }, { type: "start-step" },
    { type: "text-start", id: "first" }, { type: "text-delta", id: "first", delta: "First paragraph.\n\n" }, { type: "text-end", id: "first" }]);
  await expect(row.locator(".markdown-message")).toContainText("First paragraph.");
  if (!reduced) await expect(row).toHaveAttribute("data-exit-state", interrupted ? "running" : "paused");
  await expect(activity).toHaveCount(0);
  for (const [data, label] of [
    [{ state: "queued", ahead: 0 }, "排队中，马上开始"],
    [{ state: "retrying", attempt: 1, seconds: 30 }, "服务繁忙"],
  ] as const) {
    await emit([{ type: "data-turn-status", transient: true, data }]);
    await expect(row.locator(".reply-sections ~ .reply-pending")).toContainText(label);
    await expect(activity).toHaveCount(0);
  }
  await emit([{ type: "data-turn-status", transient: true, data: { state: "running" } }]);
  await expect(row.locator(".reply-pending")).toHaveCount(0);
  const body = await row.locator(".markdown-message").elementHandle();
  await emit(batch(25));
  await expect(activity).toContainText("25/");
  await expect(activity.locator("p")).toHaveCount(1);
  const read = (name: string) => [
    { type: "tool-input-available", toolName: "readProjectFile", toolCallId: name, input: { path: "private/" + name } },
    { type: "tool-output-available", toolCallId: name, output: {} },
  ];
  await emit(["a.md", "b.md", "c.md", "d.md"].flatMap(read));
  await expect(activity.locator("p")).toHaveCount(5);
  const retained = await activity.locator("p").nth(1).elementHandle();
  await emit(read("e.md"));
  await expect(activity.locator("p")).toHaveText([/a\.md/, /b\.md/, /c\.md/, /d\.md/, /e\.md/]);
  expect(await retained.evaluate(node => node.isConnected)).toBe(true);
  await emit([{ type: "finish-step" }, { type: "start-step" },
    { type: "text-start", id: "final" }, { type: "text-delta", id: "final", delta: "More detail.\n\n".repeat(70) }]);
  await expect(row.locator(".markdown-message")).toHaveCount(2);
  await expect(row.locator(".markdown-message").first()).toContainText("First paragraph.");
  await expect(row.locator(".markdown-message").last()).toContainText("More detail.");
  await expect(activity).toHaveCount(0);
  await emit([{ type: "text-end", id: "final" }, ...batch(26)]);
  await expect(activity).toBeVisible();
  const panel = page.getByTestId("message-list");
  await expect.poll(() => panel.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
  await panel.hover();
  await page.mouse.wheel(0, -500);
  await expect.poll(() => panel.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeGreaterThan(400);
  const paragraphs = row.locator(".markdown-message p");
  const index = await paragraphs.evaluateAll(nodes => nodes.findIndex(node => node.getBoundingClientRect().top >= innerHeight / 3));
  expect(index).toBeGreaterThan(0);
  const middle = paragraphs.nth(index);
  await expect(middle).toBeInViewport();
  const reading = await middle.evaluate(node => node.getBoundingClientRect().top);
  expect(await activity.evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThan(await panel.evaluate(node => node.getBoundingClientRect().top));
  await emit([{ type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "tail" },
    { type: "text-delta", id: "tail", delta: "Final paragraph." }, { type: "text-end", id: "tail" }]);
  await expect(row.locator(".markdown-message")).toHaveCount(3);
  await expect(row.locator(".markdown-message").last()).toContainText("Final paragraph.");
  await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
  await emit([{ type: "finish-step" }, interrupted ? { type: "abort" } : { type: "finish", finishReason: "stop" }], true);
  await expect(activity).toHaveCount(0);
  expect(Math.abs(await middle.evaluate(node => node.getBoundingClientRect().top) - reading)).toBeLessThanOrEqual(2);
  expect(await body.evaluate(node => node.isConnected)).toBe(true);
  await expect(row).not.toContainText(/已创建|已执行|private/);
  if (interrupted) await expect(row).toContainText("回复已中断");
  else await expect(row).not.toContainText("中断");
  await expect(row.locator("[data-chat-copy-body]")).toContainText(/First paragraph.*Final paragraph/s);
});

for (const interrupted of [true, false]) test(`a tool-only reply distinguishes interruption from confirmed directory creation (interrupted=${interrupted})`, async ({ page }) => {
  const emit = await mockToolTurn(page);
  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("Create a directory");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  const row = page.locator('[data-message-id="directory"]');
  await emit([
    { type: "start", messageId: "directory" },
    { type: "tool-input-available", toolCallId: "create", toolName: "organizeProjectFile", input: { operation: "mkdir", path: "notes" } },
    { type: "tool-output-available", toolCallId: "create", output: { status: "done", items: [{ path: "notes", action: "mkdir", outcome: "written" }] } },
  ]);
  await expect(row.locator(".tool-activity")).toContainText("已创建 1 个目录");
  await emit([interrupted ? { type: "abort" } : { type: "finish", finishReason: "stop" }], true);
  await expect(row.locator(".tool-activity")).toHaveCount(0);
  await expect(row).toContainText(interrupted ? "回复已中断" : "已创建 1 个目录");
  await expect(row).not.toContainText(interrupted ? "已创建" : "中断");
});

test("a download in progress survives more results joining its group", async ({ page }) => {
  await mockHistory(page, [userMessage, assistantMessage]);
  await controlledChatStream(page);
  let start!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => { start = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/media/export-1/export?format=md", async route => {
    start();
    await response;
    await route.fulfill({ body: "First result", contentType: "text/markdown" });
  });
  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("Export the documents");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
  const emit = (chunks: object[], end = false) => page.evaluate(({ chunks, end }) =>
    (window as unknown as StreamWindow).approvalStream.emit(0, chunks, end), { chunks, end });
  const file = (id: number) => [
    { type: "tool-input-available", toolCallId: "export-" + id, toolName: "convertDocument", input: {} },
    { type: "tool-output-available", toolCallId: "export-" + id, output: {
      attachmentId: "export-" + id, downloadUrl: "/api/media/export-" + id + "/export?format=md",
      format: "md", filename: "report-" + id + ".md",
    } },
  ];
  await emit([{ type: "start", messageId: "artifacts" }, ...file(1)]);
  const first = page.getByRole("button", { name: /report-1\.md/ });
  try {
    await first.click();
    await requested;
    await emit([...file(2), ...file(3), ...file(4)]);
    await expect(page.getByText("图片和下载（4）")).toBeVisible();
    await expect(first).toBeDisabled();
    const download = page.waitForEvent("download");
    release();
    expect((await download).suggestedFilename()).toBe("report-1.md");
  } finally { release(); }
  await emit([{ type: "finish", finishReason: "stop" }], true);
});

test("reloaded interrupted replies summarize partial changes and retain distinct image versions and downloads", async ({ page }) => {
  const tool = (toolName: string, toolCallId: string, output: unknown) => ({ toolName, toolCallId, state: "output-available", input: {}, output });
  const image = { kind: "local-file-image", format: "png", path: "one/chart.png", version: "first", imageId: "local-a",
    grantId: null, grantRevision: null, width: 1, height: 1, byteSize: 1, frame: "still" };
  const download = { attachmentId: "abc", filename: "report.md", format: "md", downloadUrl: "/api/media/abc/export?format=md" };
  const tools = [tool("editProjectFiles", "partial", { status: "partial", items: ["written", "needs-check", "not-run", "not-run"].map((outcome, i) => ({ path: String(i), outcome })) }),
    ...[image, { ...image, imageId: "local-b" }, { ...image, version: "second", imageId: "local-c" }, { ...image, path: "two/chart.png", imageId: "local-d" }]
      .map((output, i) => tool("readProjectFile", "image-" + i, output)),
    tool("convertDocument", "doc1", download), tool("convertDocument", "doc2", download),
    tool("convertDocument", "doc3", { ...download, attachmentId: "def", downloadUrl: "/api/media/def/export?format=md" })];
  await mockHistory(page, [userMessage, { ...assistantMessage, status: "error",
    content: "__ASSISTANT_TOOL_MESSAGE__:" + JSON.stringify({ type: "assistant-tool-message", text: "Review changes", tools }) }]);
  await page.goto("/chat");
  const row = page.locator('[data-message-id="assistant-1"]');
  await expect(row.getByRole("status")).toContainText(/回复已中断.*1 项待核验.*2 项未执行/);
  await expect(row.locator(".tool-activity")).toHaveCount(0);
  const summary = row.getByText("图片和下载（5）");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(row.getByText("chart.png", { exact: true })).toHaveCount(3);
  await expect(row.getByRole("button", { name: /report.md/ })).toHaveCount(2);
});

for (const { width, reducedMotion } of [
  { width: 1440, reducedMotion: false },
  { width: 390, reducedMotion: false },
  { width: 390, reducedMotion: true },
]) {
  test(`streaming follows late layout changes and folds completed reasoning at ${width}px with reduced motion ${reducedMotion}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await mockHistory(page, [userMessage, { ...assistantMessage, content: 'Previous answer.\n\n'.repeat(50) }]);
    await controlledChatStream(page);
    let releaseImage!: () => void;
    const imageGate = new Promise<void>(resolve => { releaseImage = resolve; });
    await page.route('**/stream-layout.svg', async route => {
      await imageGate;
      await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="1000"><rect width="300" height="1000" fill="#64748b"/></svg>' });
    });
    await page.goto('/chat');
    await page.getByPlaceholder(/输入你的问题/).fill('Show your reasoning and explain the layout');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
    const panel = page.getByTestId('message-list');
    const gap = () => panel.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
    try {
      await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
        { type: 'start', messageId: 'layout-answer' },
        { type: 'reasoning-start', id: 'thought' },
        { type: 'reasoning-delta', id: 'thought', delta: 'Compare the options before answering.\n'.repeat(24) },
      ]));
      const reasoning = page.locator('.message-reasoning');
      await expect(reasoning).toHaveAttribute('open', '');
      await expect.poll(gap).toBeLessThanOrEqual(2);
      // Reasoning folds, with a transition, the moment the answer starts.
      const folding = await reasoning.evaluate(async node => {
        const initial = node.getBoundingClientRect().height;
        (window as unknown as StreamWindow).approvalStream.emit(0, [
          { type: 'reasoning-end', id: 'thought' },
          { type: 'text-start', id: 'answer' },
          { type: 'text-delta', id: 'answer', delta: '![Delayed layout](/stream-layout.svg)\n\n' + 'Answer paragraph.\n\n'.repeat(25) },
        ]);
        const heights: number[] = [];
        for (let i = 0; i < 90; i++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          heights.push(node.getBoundingClientRect().height);
          if (!(node as HTMLDetailsElement).open && !node.getAnimations({ subtree: true }).length) break;
        }
        return { initial, heights, final: node.getBoundingClientRect().height, duration: getComputedStyle(node, '::details-content').transitionDuration };
      });
      await expect(reasoning).not.toHaveAttribute('open', '');
      expect(folding.final).toBeLessThan(folding.initial - 100);
      if (reducedMotion) expect(folding.duration).toBe('0s');
      else expect(folding.heights.some(height => height > folding.final + 1 && height < folding.initial - 1)).toBe(true);
      const image = page.getByAltText('Delayed layout');
      await expect(image).toBeAttached();
      await expect.poll(gap).toBeLessThanOrEqual(2);
      const beforeImage = await panel.evaluate(node => node.scrollTop);
      releaseImage();
      await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalHeight)).toBe(1000);
      await expect.poll(gap).toBeLessThanOrEqual(2);
      expect(await panel.evaluate(node => node.scrollTop)).toBeGreaterThan(beforeImage + 100);
      await page.setViewportSize({ width, height: 720 });
      await expect.poll(gap).toBeLessThanOrEqual(2);

      // User scroll intent wins over incoming text and late layout changes.
      await panel.hover();
      const bottom = await panel.evaluate(node => node.scrollTop);
      await page.mouse.wheel(0, -500);
      await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBeLessThan(bottom - 100);
      const reading = await panel.evaluate(node => node.scrollTop);
      await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
        { type: 'text-delta', id: 'answer', delta: 'New streamed section.\n\n'.repeat(12) },
      ]));
      const latest = page.getByRole('button', { name: '回到最新', exact: true });
      await expect(latest).toBeVisible();
      expect(await panel.evaluate(node => node.scrollTop)).toBeCloseTo(reading, 0);
      await latest.click();
      await expect.poll(gap).toBeLessThanOrEqual(2);
      await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
        { type: 'text-delta', id: 'answer', delta: 'Following resumed.\n\n'.repeat(12) },
      ]));
      await expect(panel).toContainText('Following resumed.');
      await expect.poll(gap).toBeLessThanOrEqual(2);

      // Removing the running controls changes the available width, not the
      // selected model. Reapplying its old width can unwrap an entire row.
      const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
      await picker.evaluate(node => {
        new MutationObserver(() => {
          if (node.style.width) node.dataset.resizedOnFinish = "true";
        }).observe(node, { attributes: true, attributeFilter: ["style"] });
      });
      await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
        { type: 'text-end', id: 'answer' }, { type: 'finish', finishReason: 'stop' },
      ], true));
      await expect(reasoning).not.toHaveAttribute('open', '');
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
      await picker.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(picker).not.toHaveAttribute("data-resized-on-finish", "true");
      await expect.poll(gap).toBeLessThanOrEqual(2);
      await expect(latest).toHaveCount(0);
      await reasoning.locator('summary').click();
      await expect(reasoning).toHaveAttribute('open', '');
      await reasoning.locator('summary').press('Enter');
      await expect(reasoning).not.toHaveAttribute('open', '');
      await page.screenshot({ path: join(tmpdir(), `ria-reasoning-${width}-${reducedMotion ? 'reduced' : 'animated'}.png`), animations: 'disabled' });
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { releaseImage(); }
  });
}

for (const width of [1440, 390]) {
  test(`approval leaves reasoning and the reader's position intact at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await mockHistory(page, []);
    await controlledChatStream(page);
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    await page.route('**/api/conversations/*/messages', async route => {
      await historyGate;
      await route.fulfill({ json: { data: [] } });
    }, { times: 1 });
    try {
      await page.goto('/chat');
      await expect(page.getByTestId('message-skeleton')).toBeVisible();
    } finally { releaseHistory(); }
    await expect(page.locator('.chat-welcome')).toBeVisible();
    const emptyLayout = await page.getByTestId('message-list').locator('.chat-welcome').evaluate(welcome => {
      const panel = welcome.closest('[data-testid="message-list"]')!;
      const style = getComputedStyle(panel);
      return panel.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - welcome.getBoundingClientRect().height;
    });
    expect(Math.abs(emptyLayout)).toBeLessThanOrEqual(2);
    await page.getByPlaceholder(/输入你的问题/).fill('Read the folder and summarize');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
    await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: 'start', messageId: 'live-approval' },
      { type: 'reasoning-start', id: 'reasoning' },
      { type: 'reasoning-delta', id: 'reasoning', delta: Array.from({ length: 100 }, (_, i) => `Reading step ${i}: inspect the granted directory before making changes.`).join('\n') },
      { type: 'reasoning-end', id: 'reasoning' },
    ]));
    const reasoning = page.locator('.message-reasoning');
    await expect(reasoning).toHaveAttribute('open', '');
    await expect(reasoning).toContainText('Reading step 99');
    // The initial pending row still occupies space until its exit completes.
    await expect(page.locator('.chat-transcript-content > .run-status:not(.compaction-feedback)')).toHaveCount(0);
    const before = await page.locator('.chat-transcript').evaluate(panel => {
      // Reasoning scrolls inside its own short box while the turn is running.
      const body = panel.querySelector('.message-reasoning > div')!;
      body.scrollTop = (body.scrollHeight - body.clientHeight) / 2;
      body.dispatchEvent(new Event('scroll'));
      body.setAttribute('data-reader-marker', 'same-content');
      return { top: body.scrollTop, y: body.getBoundingClientRect().y, height: body.getBoundingClientRect().height };
    });
    expect(before.top).toBeGreaterThan(100);
    await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: 'tool-input-available', toolCallId: 'live-call', toolName: 'createTask', input: { title: 'Task' } },
      { type: 'tool-approval-request', toolCallId: 'live-call', approvalId: 'live-decision' },
      { type: 'finish', finishReason: 'tool-calls' },
    ], true));
    const card = page.getByRole('region', { name: '操作审批', exact: true });
    await expect(card.getByRole('button', { name: '批准', exact: true })).toBeEnabled();
    await expect(reasoning).toHaveAttribute('open', '');
    await expect(reasoning.locator('[data-reader-marker]')).toHaveCount(1);
    const position = await page.locator('.chat-transcript').evaluate(panel => ({ top: panel.querySelector('.message-reasoning > div')!.scrollTop, y: panel.querySelector('.message-reasoning > div')!.getBoundingClientRect().y, height: panel.querySelector('.message-reasoning > div')!.getBoundingClientRect().height }));
    expect(position.top).toBeCloseTo(before.top, 0);
    expect(position.y).toBeCloseTo(before.y, 0);
    expect(position.height).toBeCloseTo(before.height, 0);
    await expect(page.locator('article').last()).not.toContainText('请在输入框上方的审批卡');
    await expect(page.getByRole('button', { name: '回到最新', exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`approval-reading-${width}.png`) });
    // Manual choices survive approval pauses; completing the reply folds it.
    if (width === 390) {
      await reasoning.locator('summary').click();
      await expect(reasoning).not.toHaveAttribute('open', '');
    }
    await card.getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(2);
    await expect(card).toHaveCount(0);
    await expect(page.locator('.chat-dock')).not.toContainText('查看执行详情');
    await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(1, [
      { type: 'start', messageId: 'live-approval' },
      { type: 'tool-output-available', toolCallId: 'live-call', output: { taskId: 'created-task' } },
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: 'The task was created.' },
      { type: 'text-end', id: 'answer' },
      { type: 'finish', finishReason: 'stop' },
    ], true));
    await expect(page.locator('article').last()).toContainText('The task was created.');
    await expect(reasoning).not.toHaveAttribute('open', '');
    await expect(page.locator('.chat-dock')).not.toContainText('查看执行详情');
    const records = await openExecutionDetails(page);
    await expect(records.locator('[data-call-id="live-call"]').getByText('工具详情：创建任务 · 执行完成', { exact: true })).toBeVisible();
  });
}
