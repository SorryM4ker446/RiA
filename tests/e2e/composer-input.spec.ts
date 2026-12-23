import { expect, test, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { testPng } from "../helpers/model-provider";

const chat = { id: "typing", title: "Typing", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
const key = "ria.chat.draft." + chat.id;

async function openComposer(page: Page) {
  const model = "anthropic/claude-opus-4.6";
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(model, ["chat"])], { chat: model }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.goto("/chat");
  await expect(page.getByRole("heading", { name: chat.title, exact: true })).toBeVisible();
  return page.locator("textarea[data-chat-draft]");
}

test("composition changes the field immediately and only commits the chosen text", async ({ page }) => {
  let sent = 0;
  await page.route("**/api/chat", route => { sent++; return route.abort(); });
  const draft = await openComposer(page);
  await draft.fill("AB");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  const stored = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "{}").text, key);
  await expect.poll(stored).toBe("AB");
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await draft.evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(1, 1));
  for (const text of ["n", "ni", "nih", "niha", "nihao"]) {
    await compose(text);
    await expect(draft).toHaveValue("A" + text + "B");
    expect(await stored()).toBe("AB");
  }
  await draft.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await cdp.send("Input.insertText", { text: "你好" });
  await expect(draft).toHaveValue("A你好B");
  await expect.poll(stored).toBe("A你好B");
  expect(await draft.evaluate(node => (node as HTMLTextAreaElement).selectionStart)).toBe(3);
  await compose("n");
  await compose("");
  await expect(draft).toHaveValue("A你好B");
  await page.reload();
  await expect(draft).toHaveValue("A你好B");
  expect(sent).toBe(0);
});

test("continuous edits, deletion and replacement keep the draft and caret in sync", async ({ page }) => {
  const draft = await openComposer(page);
  await draft.fill("AB");
  await draft.evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(1, 1));
  await page.keyboard.type("123456");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
  await expect(draft).toHaveValue("A123B");
  expect(await draft.evaluate(node => (node as HTMLTextAreaElement).selectionStart)).toBe(4);
  await draft.selectText();
  await page.keyboard.press("Backspace");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  const replacement = "很长的一段文字\n".repeat(1024);
  await page.keyboard.insertText(replacement);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await page.reload();
  await expect(draft).toHaveValue(replacement);
});

test("pasting rich text skips irrelevant markup and decodes only embedded images", async ({ page }) => {
  const draft = await openComposer(page);
  await draft.fill("已有草稿");
  const upload = page.waitForResponse("**/api/media/upload");
  const result = await draft.evaluate((node, png) => {
    // Exercise the paste handler without writing to the machine's clipboard.
    function paste(html: string) {
      const data = new DataTransfer();
      data.setData("text/plain", "参考内容");
      data.setData("text/html", html);
      return node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    }
    // Count expensive work synchronously instead of relying on CI timing.
    let templates = 0;
    let byteMappings = 0;
    const create = document.createElement;
    const from = Uint8Array.from;
    document.createElement = new Proxy(create, {
      apply(target, receiver, args) {
        if (args[0] === "template") templates++;
        return Reflect.apply(target, receiver, args);
      },
    });
    Uint8Array.from = new Proxy(from, {
      apply(target, receiver, args) {
        if (typeof args[0] === "string" && args[1]) byteMappings++;
        return Reflect.apply(target, receiver, args);
      },
    });
    try {
      const prose = paste("<p><strong>参考内容</strong></p>".repeat(4096));
      const proseTemplates = templates;
      const mixed = paste(`<p>参考内容</p><IMAGE src="data:image/png;base64,A"><IMAGE src="data:image/png;base64,${png}">`);
      return { prose, mixed, proseTemplates, byteMappings };
    } finally {
      document.createElement = create;
      Uint8Array.from = from;
    }
  }, testPng.toString("base64"));
  expect((await upload).ok()).toBe(true);
  expect(result).toEqual({ prose: true, mixed: true, proseTemplates: 0, byteMappings: 0 });
  await expect(page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove')).toHaveCount(1);
  await expect(draft).toHaveValue("已有草稿");
});
