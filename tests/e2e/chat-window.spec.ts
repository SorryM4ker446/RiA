import { expect, test, type Locator } from "@playwright/test";
import { _electron } from "playwright";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startStandaloneServer } from "../helpers/standalone-server";
import { setWorkspaceAccessCookie } from "../helpers/workspace-entry";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";

type Host = typeof globalThis & { measureChat(stall: boolean): { sync: number; async: number; commits: number[] } };
function distribution(sample: number[]) {
  sample.sort((a,b) => a-b);
  return [0.5, 0.95, 1].map(q => Number(sample[Math.ceil(q * sample.length) - 1]?.toFixed(2)));
}

test("desktop typing, recovery and streamed replies @perf", async ({}, info) => {
  const server = await startStandaloneServer({ modelFixture: true });
  const desktop = await _electron.launch({
    args: [resolve("tests/helpers/chat-window.cjs"), "--user-data-dir=" + info.outputPath("profile")],
    env: { ...process.env, RIA_CHAT_TEST_ORIGIN: server.origin },
  });
  try {
    const page = await desktop.firstWindow();
    await setWorkspaceAccessCookie(page, server.origin);
    const now = new Date().toISOString();
    const model = "anthropic/claude-opus-4.6";
    let count = 2;
    await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(model, ["chat"])], { chat: model }) }));
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: [{ id: "sample", title: "Sample", lastMessageAt: now, messageCount: count }] } }));
    await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: Array.from({ length: count }, (_, i) => ({
      id: "row-" + i, clientMessageId: "m" + i, role: i % 2 ? "assistant" : "user", content: "Message " + i, createdAt: now,
    })) } }));
    const draft = page.locator("textarea[data-chat-draft]");
    const results: Record<string, unknown>[] = [];
    async function measure(name: string, input: Locator, action: () => Promise<unknown>) {
      await input.focus();
      await desktop.evaluate((_, stall) => (globalThis as Host).measureChat(stall), name === "slow-commit");
      await input.evaluate(node => {
        const state = { raf: [] as number[], after: [] as number[], handlers: [] as number[], pages: 0, lists: 0, events: 0 };
        // Count React host props replacements on the page and history, without a profiling build.
        const props = (el: Element) => Reflect.get(el, Object.keys(el).find(k => k.startsWith("__reactProps"))!);
        const root = document.querySelector(".chat-workspace")!;
        const list = document.querySelector('[data-testid="message-list"]')!;
        let main = props(root), rows = props(list);
        if (!main || !rows) throw new Error("Cannot observe React host updates in this build.");
        let start = 0;
        const handled = () => state.handlers.push(performance.now() - start);
        window.addEventListener("input", handled);
        const sample = () => {
          state.events++;
          const began = start = performance.now();
          requestAnimationFrame(() => {
            state.raf.push(performance.now() - began);
            if (props(root) !== main) state.pages++;
            if (props(list) !== rows) state.lists++;
            main = props(root);
            rows = props(list);
            setTimeout(() => state.after.push(performance.now() - began), 0);
          });
        };
        node.addEventListener("input", sample, true);
        Object.assign(node, { frame: () => new Promise(resolve => requestAnimationFrame(resolve)) });
        Object.assign(node, { finish: async () => {
          node.removeEventListener("input", sample, true);
          window.removeEventListener("input", handled);
          while (state.after.length < state.events) await new Promise(resolve => requestAnimationFrame(resolve));
          return state;
        } });
      });
      const started = performance.now();
      await action();
      const wallMs = Math.round(performance.now() - started);
      const samples = await input.evaluate(node => Reflect.get(node, "finish")()) as { raf: number[]; after: number[]; handlers: number[]; pages: number; lists: number; events: number };
      const { commits, ...ipc } = await desktop.evaluate(() => (globalThis as Host).measureChat(false));
      const result = { name, wallMs, ...samples, handlers: distribution(samples.handlers), raf: distribution(samples.raf),
        after: distribution(samples.after), over50: samples.raf.filter(value => value > 50).length,
        ...ipc, commits: commits.length, commitMs: distribution(commits) };
      results.push(result);
      console.log(JSON.stringify(result));
      expect(samples.events).toBeGreaterThan(0);
      expect(ipc.sync).toBe(0);
      if (name === "type-300" || name === "long-draft" || name === "retry") {
        // A background update can coincide with a key. The transcript must
        // not receive fresh props on every draft change.
        expect(samples.pages).toBeLessThan(samples.events);
        expect(samples.lists).toBeLessThan(samples.events);
      }
      if (name === "composition") expect([ipc.async, commits.length]).toEqual([1, 1]);
      if (name.startsWith("type-") || name === "retry") {
        expect(ipc.async).toBe(samples.events);
        expect(commits.length).toBeGreaterThan(0);
      }
    }
    async function keys(input: Locator, key: string, length: number) {
      for (let i = 0; i < length; i++) {
        await page.keyboard.press(key);
        await input.evaluate(node => Reflect.get(node, "frame")());
      }
    }
    for (count of [2, 80, 300]) {
      await page.goto(server.origin + "/chat");
      await expect(page.locator('[data-message-id="m' + (count - 1) + '"]')).toBeAttached();
      await draft.fill("warmup");
      await draft.pressSequentially("12345");
      await measure("type-" + count, draft, () => keys(draft, "1", 40));
      await expect(draft).toHaveValue("warmup12345" + "1".repeat(40));
    }
    await measure("delete", draft, () => keys(draft, "Backspace", 40));
    await measure("burst", draft, () => draft.pressSequentially("1".repeat(40)));
    await measure("slow-commit", draft, () => keys(draft, "1", 20));
    await expect(draft).toHaveValue("warmup12345" + "1".repeat(60));
    await measure("clear", draft, () => draft.fill(""));
    const cdp = await page.context().newCDPSession(page);
    await measure("composition", draft, async () => {
      for (const text of ["n", "ni", "nih", "niha", "nihao"]) {
        await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      }
      await cdp.send("Input.insertText", { text: "你好" });
    });
    await expect(draft).toHaveValue("你好");
    await measure("insert-8k", draft, () => page.keyboard.insertText("字".repeat(8192)));
    await measure("long-draft", draft, () => keys(draft, "1", 40));
    await page.reload();
    await expect(draft).toHaveValue("你好" + "字".repeat(8192) + "1".repeat(40));
    await draft.fill("");
    const queueKey = "ria.chat.queue";
    await page.evaluate(key => {
      const rows = Array.from({ length: 100 }, (_, i) => ["other-" + i, [
        { id: "failed-" + i, text: "x".repeat(4096), attachments: [], held: "failed" },
      ]]);
      window.riaDesktop!.chatStorage!.setItem(key, JSON.stringify(Object.fromEntries(rows)));
    }, queueKey);
    const failed = () => page.evaluate(key => JSON.parse(window.riaDesktop!.chatStorage!.getItem(key)!).sample?.[0]?.text, queueKey);
    await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "拒绝" } } }));
    const first = page.locator('[data-message-id="m0"]');
    await first.hover();
    await first.getByRole("button", { name: "编辑消息" }).click();
    const editor = first.locator("textarea");
    await editor.fill("edit");
    await measure("edit", editor, () => keys(editor, "1", 24));
    await first.getByRole("button", { name: "重新发送", exact: true }).click();
    await expect.poll(failed).toBe("edit" + "1".repeat(24));
    await expect(editor).toBeVisible();
    await editor.press("End");
    await measure("retry", editor, () => keys(editor, "1", 24));
    await expect.poll(failed).toBe("edit" + "1".repeat(48));
    await editor.press("Escape");
    await expect.poll(failed).toBeUndefined();
    await page.unroute("**/api/chat");
    await draft.fill("start");
    await page.evaluate(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url, location.href).pathname !== "/api/chat") return fetch(input, init);
        const id = JSON.parse(String(init?.body)).messages.at(-1).id;
        return new Response(new ReadableStream({
          start(controller) {
            const send = (chunk: object) => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(chunk) + "\n\n"));
            send({ type: "data-submission-saved", data: id, transient: true });
            send({ type: "start", messageId: "reply" });
            send({ type: "start-step" });
            send({ type: "reasoning-start", id: "r" });
            send({ type: "reasoning-delta", id: "r", delta: "Thinking ".repeat(40) });
            send({ type: "reasoning-end", id: "r" });
            for (let i = 0; i < 40; i++) {
              const path = "doc-" + i;
              send({ type: "tool-input-available", toolName: i ? "readProjectFile" : "editProjectFile", toolCallId: path, input: { path } });
              send({ type: "tool-output-available", toolCallId: path, output: i ? {} : { grantId: "test", cwd: "folder",
                fileChanges: { complete: true, files: [{ path, kind: "created", before: null, after: { bytes: 10 } }] } } });
            }
            Object.assign(window, {
              answer() {
                send({ type: "finish-step" });
                send({ type: "start-step" });
                send({ type: "text-start", id: "body" });
                const timer = setInterval(() => send({ type: "text-delta", id: "body", delta: "Word " }), 16);
                Object.assign(window, { endText() {
                  clearInterval(timer);
                  send({ type: "text-end", id: "body" });
                  send({ type: "reasoning-start", id: "replay" });
                  send({ type: "reasoning-end", id: "replay" });
                  send({ type: "text-start", id: "marker" });
                  send({ type: "text-end", id: "marker" });
                } });
              },
              finishReply() {
                send({ type: "finish-step" });
                send({ type: "finish", finishReason: "stop" });
                controller.close();
              },
            });
          },
        }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
      };
    });
    await draft.press("Enter");
    const row = page.locator('[data-message-id="reply"]');
    const thinking = row.locator(".message-reasoning");
    await expect(row.locator(".tool-activity")).toBeVisible();
    await expect(thinking).toHaveAttribute("open", "");
    const remove = row.getByRole("button", { name: "删除消息" });
    await row.hover();
    const canDelete = await remove.count();
    await page.evaluate(() => Reflect.get(window, "answer")());
    await expect(thinking).not.toHaveAttribute("open", "");
    await expect(row.locator(".tool-activity")).toHaveCount(0);
    await measure("stream", draft, () => keys(draft, "1", 40));
    await page.evaluate(() => Reflect.get(window, "endText")());
    await row.evaluate(async node => {
      const frames: number[] = [];
      const sample = () => {
        frames.push(node.querySelector(".message-reasoning")!.getBoundingClientRect().height);
        if (!node.querySelector(".edited-files")) requestAnimationFrame(sample);
      };
      sample();
      Object.assign(node, { frames });
      // Deliver the receipt separately from replay metadata, across SDK batches.
      await new Promise(resolve => setTimeout(resolve, 500));
      Reflect.get(window, "finishReply")();
    });
    await expect(row.locator(".edited-files")).toBeVisible();
    await expect(remove).toHaveCount(1);
    const frames = await row.evaluate(node => Reflect.get(node, "frames")) as number[];
    console.log({ canDelete, first: frames[0], max: Math.max(...frames), last: frames.at(-1) });
    await info.attach("desktop-input.json", { body: JSON.stringify(results), contentType: "application/json" });
    expect(canDelete).toBe(0);
    expect(Math.max(...frames)).toBeLessThanOrEqual(frames[0] + 1);
    await expect(draft).toHaveValue("1".repeat(40));
    // Simulate a second writer committing between edits. The local text
    // must stay visible, separately recoverable, and independently clearable.
    await page.evaluate(() => window.riaDesktop!.chatStorage!.setItem("ria.chat.draft.sample",
      JSON.stringify({ text: "Other window", attachments: [], updatedAt: Date.now() })));
    await draft.fill("Local version");
    const conflict = page.getByText(/本次编辑已单独保留/);
    await expect(conflict).toBeVisible();
    await expect(draft).toHaveValue("Local version");
    expect(await failed()).toBe("Local version");
    await draft.fill("");
    await expect(conflict).toHaveCount(0);
    expect(await failed()).toBeUndefined();
    await page.reload();
    await expect(draft).toHaveValue("Other window");
    await draft.fill("1".repeat(40));
    // Crash after the production handler has taken ownership and before
    // the renderer can receive a receipt or flush from its pagehide hook.
    await draft.focus();
    const crashed = page.waitForEvent("crash");
    await desktop.evaluate(({ BrowserWindow }) => {
      (globalThis as Host).measureChat(true);
      Reflect.set(globalThis, "crashOnEdit", true);
      void BrowserWindow.getAllWindows()[0].webContents.insertText("终");
    });
    await crashed;
  } finally {
    await desktop.close();
    await server.close();
  }
  const storage = new DatabaseSync(info.outputPath("profile", "chat-storage.db"), { readOnly: true });
  try {
    const row = storage.prepare("SELECT value FROM chat_storage WHERE key = ?").get("ria.chat.draft.sample");
    expect(JSON.parse(Buffer.from(row!.value as Uint8Array).toString("utf16le")).text).toBe("1".repeat(40) + "终");
  } finally { storage.close(); }
});
