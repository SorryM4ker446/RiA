import { expect, test, type Locator } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";
import { streamedReply } from "../helpers/streamed-reply";
import { useDarkTheme, useLightTheme } from "../helpers/theme";
import { fadedWords, recordWordFades, wordHighlights } from "../helpers/word-fades";

async function copyFullReply(row: Locator) {
  await expect(row.getByRole("button", { name: "复制完整回复" })).toHaveCount(0);
  await row.locator(".reply-sections .markdown-message").last().click({ button: "right" });
  await row.page().getByRole("menuitem", { name: "复制完整回复" }).click();
}

async function selectInRun(scope: Locator, value: string, backward = true) {
  const target = scope.locator("span[data-block]").filter({ hasText: value }).last();
  await target.evaluate((el, text) => {
    const node = el.firstChild as Text;
    const start = node.data.lastIndexOf(text.value);
    if (start === -1) throw new Error("Missing text in the selected run");
    const end = start + text.value.length;
    getSelection()!.setBaseAndExtent(node, text.backward ? end : start, node, text.backward ? start : end);
  }, { value, backward });
}

test("split CRLF fences and formulas keep their source on completion and stop across real desktop reloads @desktop", async () => {
  const start = "开头\r\n\r\n~~~js\r\nconst a = 1;\r";
  const middle = "\n\r\nconst b = 2;\r\n~~~\r\n\r\n中间 $x$。价格 $5 和 $10。";
  const end = "\r\n\r\n## 结论\r\n\r\n结果 $a+b$。";
  const win = await startDesktopWindow("full", { gatedReplies: { complete: [start, middle, end], stop: [start, middle, end] } });
  try {
    const { page, server } = win;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    for (const gate of ["complete", "stop"]) {
      const { id } = (await browserApi(page, "/api/conversations", "POST", { title: gate })).body.data;
      await page.goto(server.origin + "/chat?conversationId=" + id);
      const draft = page.locator("textarea[data-chat-draft]");
      await draft.fill("OFFLINE_STREAM_GATE_" + gate);
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
      await draft.press("Enter");
      const row = page.locator('[data-message-role="assistant"]');
      const code = row.locator(".code-block pre");
      const stop = page.getByRole("button", { name: "停止", exact: true });
      await expect(code).toHaveText("const a = 1;");
      server.releaseProvider(gate);
      await expect(row).toContainText("中间");
      await expect(code).toHaveCount(1);
      await expect(code).toHaveText("const a = 1;\n\nconst b = 2;");
      await page.reload();
      await expect(row).toContainText("中间");
      await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
      await expect(stop).toBeVisible();
      if (gate === "stop") await stop.click();
      else server.releaseProvider(gate);
      await expect(stop).toBeHidden();
      const done = gate === "complete";
      const verify = async () => {
        await expect(row).toHaveCount(1);
        await expect(code).toHaveCount(1);
        await expect(code).toContainText("const b = 2;");
        expect((await code.textContent())?.replace(/\r\n/g, "\n")).toBe("const a = 1;\n\nconst b = 2;");
        await expect(row).toContainText("价格 $5 和 $10。");
        await expect(row.locator(".katex annotation")).toHaveText(done ? ["x", "a+b"] : ["x"]);
        await expect(row.locator(".markdown-message h2")).toHaveCount(done ? 1 : 0);
        await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
      };
      await verify();
      const stored = server.readRows("SELECT status,content FROM messages WHERE chatId=? AND role='assistant'", id);
      expect(stored).toHaveLength(1);
      expect(stored[0].status).toBe(done ? "success" : "error");
      expect(decodePersistedAssistantToolMessage(String(stored[0].content))?.text).toBe(start + middle + (done ? end : ""));
      await page.reload();
      await verify();
    }
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(2);
  } finally {
    await win.close();
  }
});

test("progress interleaved with tool calls leaves one saved answer across desktop restart and backup restore @desktop", async () => {
  const win = await startDesktopWindow();
  try {
    const { server } = win;
    await expect(win.page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(win.page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const { id } = (await browserApi(win.page, "/api/conversations", "POST", { title: "检查进度" })).body.data;
    const url = server.origin + "/chat?conversationId=" + id;
    await win.page.goto(url);
    const draft = win.page.locator("textarea[data-chat-draft]");
    await draft.fill("OFFLINE_PLAN_WITH_PROGRESS");
    await expect(win.page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await draft.press("Enter");
    const notes = ["先检查配置。", "再核对修改。"];
    const result = "## 结论\n\n三个步骤都完成了。";
    async function verify(chatId: string) {
      const page = win.page;
      const row = page.locator('[data-message-role="assistant"]');
      const toggle = row.getByRole("button", { name: "先前输出" });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(row).toHaveCount(1);
      const sections = row.locator(".reply-sections .markdown-message");
      await expect(sections).toHaveCount(3);
      await expect(sections.last().locator("h2")).toHaveText("结论");
      await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
      await page.evaluate(() => {
        navigator.clipboard.writeText = async text => { (window as Window & { copied?: string }).copied = text; };
      });
      const copied = () => page.evaluate(() => (window as Window & { copied?: string }).copied);
      await row.getByRole("button", { name: "复制这条回答" }).click();
      expect(await copied()).toBe(result);
      await toggle.click();
      await expect(sections.first()).toBeVisible();
      await expect(sections.nth(1)).toHaveText(notes[1]);
      await copyFullReply(row);
      expect(await copied()).toBe([...notes, result].join("\n\n"));
      const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", chatId);
      expect(rows).toHaveLength(1);
      const saved = decodePersistedAssistantToolMessage(String(rows[0].content));
      expect(saved?.text).toBe(notes.join("") + result);
      expect(saved?.tools.map(tool => [tool.toolCallId, tool.state])).toEqual(
        [0, 1, 2].map(index => ["plan-call-" + index, "output-available"]));
    }
    await verify(id);
    await win.restart();
    await expect(win.page.locator(".desktop-startup")).toHaveCount(0);
    await win.page.goto(url);
    await verify(id);

    // A portable restore assigns a new chat ID and removes private replay
    // data. The original text, public section boundaries and calls survive.
    const backup = await browserApi(win.page, "/api/backups", "POST");
    expect(backup.status).toBe(201);
    const restored = await win.page.context().request.post(server.origin + "/api/backups/" + backup.body.data.id, {
      data: { confirm: true },
    });
    expect(restored.status()).toBe(200);
    const version = (await restored.json()).data.safetyBackupId;
    await expect(win.page.locator("html")).toHaveAttribute("data-workspace-version", version);
    const chats = (await browserApi(win.page, "/api/conversations")).body.data;
    expect(chats).toHaveLength(1);
    expect(chats[0].id).not.toBe(id);
    await win.page.goto(server.origin + "/chat?conversationId=" + chats[0].id);
    await verify(chats[0].id);
  } finally {
    await win.close();
  }
});

test("a long streaming paragraph keeps only new words in motion and preserves selection through retirement @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await win.page.addInitScript(recordWordFades);
    const { write, finish, row, draft, copied } = await streamedReply(page, server.origin);
    const markdown = row.locator(".markdown-message");
    const run = markdown.locator("span[data-block]");
    const paragraph = "Long reply [1]: " + "x ".repeat(70_000).trim();
    await write(paragraph);
    await expect(markdown).toHaveAttribute("data-streaming", "true");
    await expect(run).toHaveCount(1);
    const first = Array<string>(20).fill("x");
    expect(await fadedWords(page)).toEqual(first);
    expect(await markdown.textContent()).toBe(paragraph);
    const original = await run.evaluateHandle(el => el.firstChild!);
    await write(" marker");
    await expect.poll(() => fadedWords(page)).toEqual([...first, "marker"]);
    expect(await original.evaluate(node => node.isConnected && node.parentElement?.childNodes.length === 1)).toBe(true);
    await original.dispose();
    await selectInRun(markdown, "marker", false);
    const more = " tail".repeat(48) + " 👩‍🔬";
    await write(more);
    const recorded = [...first, "marker", ...Array<string>(19).fill("tail"), "👩‍🔬"];
    await expect.poll(() => fadedWords(page)).toEqual(recorded);
    await expect(run).toHaveCount(1);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("marker");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await page.evaluate(wordHighlights)).toEqual([]);
    await write(" static");
    await expect(markdown).toContainText("static");
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("marker");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await write(" fresh");
    await expect.poll(() => fadedWords(page)).toEqual([...recorded, "fresh"]);
    await finish();
    await expect(markdown).not.toHaveAttribute("data-streaming");
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await page.evaluate(wordHighlights)).toEqual([]);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("marker");
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(paragraph + " marker" + more + " static fresh");
    await draft.fill("下一条");
    await expect(draft).toHaveValue("下一条");
    expect(errors).toEqual([]);
  } finally {
    await win.close();
  }
});

test("streaming prose wraps long tokens and keeps the same lines after the last word @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, finish, row, copied } = await streamedReply(page, server.origin);
    const markdown = row.locator(".markdown-message");
    const long = "LongWordWithoutAnySpaces".repeat(5);
    const mixed = "There are 3 ways to check the result. 先检查 **更新内容** 和记录，再决定是否继续。In our case the official announcement is a good place to start.";
    await write(long);
    await expect(markdown).toHaveText(long);
    await markdown.evaluate(async el => {
      await document.fonts.ready;
      (el as HTMLElement).style.width = "247px";
    });
    const heights = () => markdown.locator("p").evaluateAll(items => items.map(p => p.getBoundingClientRect().height));
    const [first] = await heights();
    expect(await markdown.locator("p").evaluate(p => {
      const range = document.createRange();
      range.selectNodeContents(p);
      return range.getBoundingClientRect().width <= p.clientWidth + 1;
    })).toBe(true);
    await write("\n\n" + mixed);
    await expect(markdown.locator("p")).toHaveCount(2);
    const arriving = await heights();
    expect(arriving[0]).toBe(first);
    expect(await markdown.locator("p").last().evaluate(p => {
      const tail = p.lastElementChild;
      return tail?.childNodes.length === 1 && tail.firstChild?.nodeType === Node.TEXT_NODE && tail.textContent?.endsWith("to start.");
    })).toBe(true);
    await finish();
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await heights()).toEqual(arriving);
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(long + "\n\n" + mixed);
  } finally {
    await win.close();
  }
});

test("word fades use each theme's own text, quote and link colors and honor forced colors @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await page.addInitScript(recordWordFades);
    const { write, finish, row } = await streamedReply(page, server.origin);
    const runs = row.locator(".markdown-message span[data-block]");
    const colors = () => runs.evaluateAll(items => items.map(el => [
      getComputedStyle(el).color, getComputedStyle(el, "::highlight(ria-word-0)").color,
      getComputedStyle(el, "::highlight(ria-word-15)").color,
    ]));
    for (const source of ["Read **this** [source](https://example.org) carefully.", "\n\n> Read [more](https://example.org) here."]) {
      await write(source);
      const selector = source.includes("> Read") ? "blockquote a" : "p a";
      await expect(row.locator(selector)).toHaveCount(1);
      await expect(row.locator(selector + " span[data-block]")).toHaveCount(1);
      const themes: string[] = [];
      for (const setTheme of [useDarkTheme, useLightTheme]) {
        await setTheme(page);
        // Links transition their foreground on a theme change. Compare the
        // two settled palettes, including links nested inside a quotation.
        await row.locator(selector).evaluate(el => Promise.all(el.getAnimations()
          .filter(animation => animation instanceof CSSTransition && animation.transitionProperty === "color")
          .map(animation => animation.finished)));
        const runs = await colors();
        expect(new Set(runs.map(([text]) => text)).size).toBeGreaterThan(1);
        for (const [text, first, last] of runs) {
          expect(first).toBe(text.replace("rgb(", "rgba(").replace(")", ", 0.68)"));
          expect(last).toBe(text.replace("rgb(", "rgba(").replace(")", ", 0.98)"));
        }
        themes.push(runs[0][0]);
      }
      expect(themes[1]).not.toBe(themes[0]);
    }
    const previous = await fadedWords(page);
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "no-preference" });
    await expect(runs).toHaveCount(0);
    await write(" Static.");
    await expect(row).toContainText("Static.");
    expect(await page.evaluate(wordHighlights)).toEqual([]);
    expect(await fadedWords(page)).toEqual(previous);
    await page.emulateMedia({ forcedColors: "none", reducedMotion: "no-preference" });
    await write(" New.");
    await expect.poll(() => fadedWords(page)).toEqual([...previous, "New."]);
    await finish();
    await expect(runs).toHaveCount(0);
    expect(await page.evaluate(wordHighlights)).toEqual([]);
  } finally {
    await win.close();
  }
});

test("missing native highlights leave complete static, selectable and copyable text @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await page.addInitScript(() => Object.defineProperty(CSS, "highlights", { value: undefined }));
    const { write, finish, row, copied } = await streamedReply(page, server.origin);
    const source = "开头 👩‍🔬 **important**";
    await write(source);
    await expect(row.locator("strong")).toHaveText("important");
    await expect(row.locator("span[data-block]")).toHaveCount(0);
    await row.locator("strong").evaluate(el => getSelection()!.selectAllChildren(el));
    await write(" text.");
    await expect(row).toContainText("important text.");
    await finish();
    await expect(row.locator("[data-streaming]")).toHaveCount(0);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("important");
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(source + " text.");
  } finally {
    await win.close();
  }
});

test("a CRLF fence keeps focus, scroll position, selection and copy source through highlighting and completion @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, finish, row, copied } = await streamedReply(page, server.origin);
    const code = "const value = '" + "abcdef".repeat(900) + "';\r\n\r\nconst next = 2;";
    const opening = "开头\r\n\r\n~~~js\r\n";
    await write(opening + code.slice(0, -17));
    await write(code.slice(-17));
    const pre = row.locator(".code-block pre");
    await expect(pre).toContainText("const next = 2;");
    const handle = await pre.elementHandle();
    await pre.evaluate(el => {
      el.focus();
      el.scrollLeft = 260;
      const text = el.querySelector("code")!.firstChild!;
      const index = text.textContent!.indexOf("next");
      window.getSelection()!.setBaseAndExtent(text, index + 4, text, index);
    });
    await write("\r\n~~~\r");
    await write("\n\r\n结尾");
    await expect(row.locator(".hljs-keyword").last()).toHaveText("const");
    await expect(row.locator(".markdown-message")).toContainText("结尾");
    await finish();
    await expect(row.locator("span[data-block]")).toHaveCount(0);
    await expect(pre).toHaveCount(1);
    await expect(pre).toBeFocused();
    expect(await handle!.evaluate(el => [el.isConnected, el.scrollLeft, window.getSelection()?.toString()])).toEqual([true, 260, "next"]);
    await row.getByRole("button", { name: "复制代码" }).click();
    expect((await copied())?.replace(/\r\n/g, "\n")).toBe(code.replace(/\r\n/g, "\n"));
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(opening + code + "\r\n~~~\r\n\r\n结尾");
  } finally {
    await win.close();
  }
});

test("a reader keeps the selected diagram source while an untouched diagram opens automatically @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, finish, row, copied } = await streamedReply(page, server.origin);
    const source = "graph TD\r\n  A[Start] --> B[End]\r\n  %% " + "reading ".repeat(48) + "done";
    await write("~~~mermaid\r\n" + source);
    const diagrams = row.locator(".mermaid-block");
    const first = diagrams.first();
    const code = first.locator("pre");
    await expect(code).toContainText("Start");
    const host = await code.elementHandle();
    await code.evaluate(el => {
      el.focus();
      el.scrollLeft = 80;
      const text = el.querySelector("code")!.firstChild!;
      window.getSelection()!.setBaseAndExtent(text, 0, text, 5);
    });
    await write("\r\n~~~\r\n\r\n~~~mermaid\r\ngraph TD\r\n X --> Y");
    await expect(diagrams).toHaveCount(2);
    await expect(diagrams.last().locator("pre")).toContainText("X --> Y");
    await write("\r\n~~~");
    await finish();
    await expect(first).toHaveAttribute("data-state", "drawn");
    await expect(diagrams.last().locator(".mermaid-diagram svg")).toBeVisible();
    expect(await host!.evaluate(el => [el.isConnected, el === document.activeElement, el.scrollLeft, window.getSelection()?.toString()]))
      .toEqual([true, true, 80, "graph"]);
    await first.getByRole("button", { name: "复制代码" }).click();
    expect((await copied())?.replace(/\r\n/g, "\n")).toBe(source.replace(/\r\n/g, "\n"));
    await first.getByRole("button", { name: "图表" }).click();
    await expect(first.locator(".mermaid-diagram svg")).toBeVisible();
    await first.getByRole("button", { name: "源码" }).click();
    await expect(code).toContainText("Start");
  } finally {
    await win.close();
  }
});

test("a large table and first formulas finish in order while the next draft stays editable @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { row, draft, write, finish, copied } = await streamedReply(page, server.origin);
    const line = (i: number) => `| ${i} | [来源](https://example.org) | 数字 ${i} |\n`;
    const table = "| id | 链接 | 值 |\n|---|---|---|\n" + Array.from({ length: 400 }, (_, i) => line(i)).join("");
    const formulas = Array.from({ length: 45 }, (_, i) => `a_{${i}}+x^2`);
    const headings = Array.from({ length: 16 }, (_, i) => `第 ${i + 1} 节`);
    const sections = headings.map(title => `### ${title}\n\n正文\n\n`).join("");
    const end = line(400) + "\n" + sections + formulas.map(tex => `结果 $${tex}$。`).join(" ");
    await draft.focus();
    await write(table);
    const rows = row.locator("tbody tr");
    await expect(rows.first()).toContainText("数字 0");
    await page.keyboard.insertText("保留下次输入");
    await write(end);
    await expect(row.locator(".markdown-message h3")).toHaveText(headings);
    await finish();
    await expect(row.locator("thead")).toHaveCount(1);
    await expect(rows.locator("td:first-child")).toHaveText(Array.from({ length: 401 }, (_, i) => String(i)));
    await expect(row.locator(".katex annotation")).toHaveText(formulas);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("保留下次输入");
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(table + end);
  } finally {
    await win.close();
  }
});

test("a growing table keeps one header, scroll, selection and focus through a late link definition @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, finish, row, copied } = await streamedReply(page, server.origin);
    const header = "| 行 | 内容 | 链接 | 备注 |\r\n|:-|:-:|:-|--:|\r\n";
    const rows = Array.from({ length: 100 }, (_, i) =>
      `|line-${i}|${i === 0 ? "long".repeat(90) : "内容"}|${i === 48 ? "[旁注][ref] " : ""}[参考${i}](https://example.org/${i})|${i < 62 ? "[注释][ref]" : "😀"}|\r\n`);
    const table = row.locator(".markdown-table-wrap");
    const body = table.locator("tbody tr");
    await write(header + rows.slice(0, 32).join(""));
    await expect(body).toHaveCount(32);
    const host = await table.elementHandle();
    const link = body.nth(8).locator("a");
    await link.evaluate(el => el.focus({ preventScroll: true }));
    await table.evaluate(el => el.scrollLeft = 100);
    await write(rows.slice(32, 64).join("") + "|");
    await expect(body).toHaveCount(65);
    await expect(link).toBeFocused();
    const lateLink = body.nth(48).getByRole("link", { name: "参考48" });
    await lateLink.evaluate(el => el.focus({ preventScroll: true }));
    const cell = body.nth(48).locator("td").first();
    const previous = await cell.elementHandle();
    await cell.evaluate(el => {
      const text = el.firstChild!;
      window.getSelection()!.setBaseAndExtent(text, 7, text, 0);
    });
    await write(rows.slice(64).join("").slice(1));
    await expect(body).toHaveCount(100);
    expect(await previous!.evaluate(el => el.isConnected)).toBe(true);
    await expect(row.locator("span[data-block]")).toHaveCount(0);
    const trailing = "\r\n[ref]: https://example.net\r\n\r\n## 结论";
    await write(trailing);
    await expect(body.nth(55).getByRole("link", { name: "注释" })).toHaveAttribute("href", "https://example.net");
    await expect(body.nth(48).getByRole("link", { name: "旁注" })).toHaveAttribute("href", "https://example.net");
    await finish();
    await expect(row.locator(".markdown-message")).not.toHaveAttribute("data-streaming");
    await expect(table.locator("thead")).toHaveCount(1);
    await expect(table.locator("tbody")).toHaveCount(1);
    await expect(body).toHaveCount(100);
    await expect(lateLink).toBeFocused();
    expect(await host!.evaluate(el => [el.isConnected, el.scrollLeft, getSelection()?.toString()])).toEqual([true, 100, "line-48"]);
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(header + rows.join("") + trailing);
  } finally {
    await win.close();
  }
});

test("footnote destinations and keyboard return links stay in the same message @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, finish, row } = await streamedReply(page, server.origin);
    await write("正文[^a]，再次[^a]。补充[^a-2]。[外链](https://example.org)\n\n[^a]: 说明甲\n[^a-2]: 说明乙\n\n最后一段");
    const prose = row.locator(".markdown-message > p").last();
    await expect(prose).toHaveText("最后一段");
    const stars = () => row.locator(".markdown-message *").evaluateAll(nodes =>
      nodes.filter(node => getComputedStyle(node, "::after").animationName === "stream-star-breathe")
        .map(node => node.textContent));
    await expect.poll(stars).toEqual(["最后一段"]);
    await write("\n\n###### 末级标题");
    await expect.poll(stars).toEqual(["末级标题"]);
    await finish();
    await expect.poll(stars).toEqual([]);
    const first = row.locator("[data-footnote-ref]").first();
    const second = row.locator("[data-footnote-ref]").nth(1);
    const third = row.locator("[data-footnote-ref]").last();
    await expect(row.locator("[data-footnote-ref]")).toHaveCount(3);
    const target = row.locator("section.footnotes li").first();
    const id = await target.getAttribute("id");
    expect(id).toBeTruthy();
    await expect(first).toHaveAttribute("href", "#" + id);
    await expect(page.locator('[id="' + id + '"]')).toHaveCount(1);
    await expect(first).toHaveAttribute("aria-describedby", (await row.locator("section.footnotes h2").getAttribute("id"))!);
    await second.press("Enter");
    await expect(target).toBeFocused();
    await target.locator("[data-footnote-backref]").last().press("Enter");
    await expect(second).toBeFocused();
    await third.press("Enter");
    const other = row.locator("section.footnotes li").last();
    await expect(other).toBeFocused();
    await other.locator("[data-footnote-backref]").press("Enter");
    await expect(third).toBeFocused();
    await expect(row.getByRole("link", { name: "外链" })).toHaveAttribute("target", "_blank");
    expect(new URL(page.url()).hash).toBe("");
  } finally {
    await win.close();
  }
});

function readReceipt(toolCallId: string) {
  return { toolName: "readProjectFile", toolCallId, state: "output-available", input: { path: toolCallId + ".md" }, output: { text: "read" } };
}

function nextStep(id: string, next: string) {
  return [{ type: "text-end", id },
    { type: "tool-input-available", toolCallId: id, toolName: "readProjectFile", input: { path: id + ".md" } },
    { type: "tool-output-available", toolCallId: id, output: { text: "read" } },
    { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: next }];
}

test("success folds only previous work, preserves ordered Markdown, and offers both copies @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { write, emit, finish, row, copied, save } = await streamedReply(win.page, win.server.origin);
    const sections = row.locator(".reply-sections .markdown-message");
    await write("先查资料。");
    await expect(sections).toHaveText("先查资料。");
    const first = await sections.elementHandle();
    await emit(nextStep("a", "b"));
    await expect(row.locator("[data-streaming]")).toHaveCount(0);
    await write("再核对。", "b");
    await expect(sections).toHaveText(["先查资料。", "再核对。"]);
    await emit(nextStep("b", "c"));
    await write("## 结论\n\n**正确**", "c");
    await expect(sections.last().locator("h2")).toHaveText("结论");
    await expect(sections.last().locator("strong")).toHaveText("正确");
    await expect(sections.first()).toBeVisible();
    await expect(row.locator("[data-streaming]")).toHaveCount(1);
    const answer = "## 结论\n\n**正确**";
    await save({ text: "先查资料。再核对。" + answer, tools: ["a", "b"].map(readReceipt), completion: { delivery: "reported" },
      steps: [{ calls: ["a"], text: "先查资料。" }, { calls: ["b"], text: "再核对。" }, { calls: [], text: answer }] });
    await finish("c");
    const disclosure = row.getByRole("button", { name: "先前输出" });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(sections.first()).toHaveAttribute("hidden", "until-found");
    await expect(sections.nth(1)).toHaveAttribute("hidden", "until-found");
    await expect(sections.last()).toBeVisible();
    expect(await first!.evaluate(el => el.isConnected && el.textContent)).toBe("先查资料。");
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe("## 结论\n\n**正确**");
    await copyFullReply(row);
    expect(await copied()).toBe("先查资料。\n\n再核对。\n\n## 结论\n\n**正确**");
    await expect(win.page.locator(".toast-title")).toHaveText("已复制");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    const word = sections.last().locator("strong");
    await word.evaluate(node => window.getSelection()!.selectAllChildren(node));
    await word.click({ button: "right" });
    await win.page.getByRole("menuitem", { name: "复制", exact: true }).click();
    expect(await copied()).toBe("正确");
    await win.page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
    });
    await row.locator("[data-chat-copy-body]").press("Shift+F10");
    await win.page.getByRole("menuitem", { name: "复制完整回复" }).press("Enter");
    await expect(win.page.getByRole("region", { name: "通知" }).getByRole("alert")).toContainText("复制失败，请检查系统剪贴板权限");
    await expect(row.getByRole("button", { name: "复制这条回答" })).toBeVisible();
    await disclosure.press("Enter");
    await expect(sections.first()).toBeVisible();
    await expect(sections.nth(1)).toBeVisible();
    await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
    await disclosure.press("Space");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await win.desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.findInPage("再核对");
    });
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await win.desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.stopFindInPage("clearSelection");
    });
    await expect(sections.nth(1)).toBeVisible();
    await win.page.reload();
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(sections.last().locator("h2")).toHaveText("结论");
    await expect(sections).toHaveCount(3);
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(answer);
  } finally {
    await win.close();
  }
});

test("a failed picture preview keeps the selected text and both Markdown copy choices @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, emit, finish, row, copied } = await streamedReply(page, server.origin);
    const before = "已找到 **插图** 位置。";
    await write(before);
    await expect(row.locator("strong")).toHaveText("插图");
    const selected = await row.locator("strong").elementHandle();
    await selected!.evaluate(element => window.getSelection()!.selectAllChildren(element.firstChild!));
    const tool = { toolCallId: "illustration", toolName: "generateImage" };
    await emit([{ type: "text-end", id: "a" }, { type: "tool-input-start", ...tool }]);
    await expect(row.getByTestId("generating-picture")).toBeVisible();
    const reading = () => selected!.evaluate(element => [element.isConnected, window.getSelection()?.toString()]);
    expect(await reading()).toEqual([true, "插图"]);
    await emit([
      { type: "tool-input-available", ...tool, input: { operation: "create", prompt: "A lake" } },
      { type: "tool-output-error", toolCallId: tool.toolCallId, errorText: "No picture" },
      { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "b" },
    ]);
    await write("## 结论", "b");
    await expect(row.locator("h2")).toHaveText("结论");
    expect(await reading()).toEqual([true, "插图"]);
    await finish("b");
    await expect(row.getByTestId("generating-picture")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "先前输出" })).toHaveAttribute("aria-expanded", "true");
    expect(await reading()).toEqual([true, "插图"]);
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe("## 结论");
    await copyFullReply(row);
    expect(await copied()).toBe(before + "\n\n## 结论");
  } finally {
    await win.close();
  }
});

test("a failed picture call between two halves of a Markdown phrase leaves one continuous answer @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { write, emit, finish, row, save, copied } = await streamedReply(win.page, win.server.origin);
    const tool = { toolCallId: "preview", toolName: "generateImage", input: { operation: "create", prompt: "A lake" } };
    await write("先读 **关键");
    await emit([{ type: "text-end", id: "a" }, { type: "tool-input-available", ...tool }]);
    await expect(row.getByTestId("generating-picture")).toBeVisible();
    await emit([
      { type: "tool-output-error", toolCallId: tool.toolCallId, errorText: "No picture" },
      { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "b" },
    ]);
    await write("内容**。", "b");
    await expect(row.getByTestId("generating-picture")).toHaveCount(0);
    await expect(row.locator(".markdown-message strong")).toHaveText("关键内容");
    const full = "先读 **关键内容**。";
    await save({ text: full, tools: [{ ...tool, state: "output-error", errorText: "No picture" }],
      steps: [{ text: "先读 **关键", calls: [tool.toolCallId] }, { text: "内容**。", calls: [] }], completion: { delivery: "reported" } });
    await finish("b");
    const verify = async () => {
      await expect(row.locator(".markdown-message")).toHaveCount(1);
      await expect(row.locator(".markdown-message strong")).toHaveText("关键内容");
      await expect(row.getByRole("button", { name: "先前输出" })).toHaveCount(0);
      await row.locator(".markdown-message").click({ button: "right" });
      await expect(win.page.getByRole("menu", { name: "右键菜单" })).toBeVisible();
      await expect(win.page.getByRole("menuitem", { name: "复制完整回复" })).toHaveCount(0);
      await win.page.keyboard.press("Escape");
      await row.getByRole("button", { name: "复制这条回答" }).click();
      expect(await copied()).toBe(full);
    };
    await verify();
    await win.page.reload();
    await verify();
  } finally {
    await win.close();
  }
});

test("whole and partial paragraph selections survive changes to text runs @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await win.page.addInitScript(recordWordFades);
    const { write, finish, row } = await streamedReply(page, server.origin);
    const paragraph = row.locator(".markdown-message p").last();
    const selected = () => page.evaluate(() => getSelection()?.toString());
    await write("Alpha beta gamma");
    await expect.poll(() => fadedWords(page)).toEqual(["Alpha", "beta", "gamma"]);
    await expect(paragraph.locator("span[data-block]")).toHaveCount(1);
    await paragraph.evaluate(p => getSelection()!.setBaseAndExtent(p, p.childNodes.length, p, 0));
    await write(" plus");
    await expect(paragraph).toHaveText("Alpha beta gamma plus");
    expect(await selected()).toBe("Alpha beta gamma");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(paragraph.locator("span[data-block]")).toHaveCount(0);
    expect(await selected()).toBe("Alpha beta gamma");
    expect(await page.evaluate(() => getSelection()?.direction)).toBe("backward");

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await write("\n\n**Start** middle *end*");
    await expect(paragraph.locator("span[data-block]")).toHaveCount(3);
    await paragraph.evaluate(p => {
      const start = p.querySelector("strong span[data-block]")!;
      const end = p.querySelector("em span[data-block]")!;
      getSelection()!.setBaseAndExtent(start.firstChild!, 5, end.firstChild!, 0);
    });
    expect(await selected()).toBe(" middle ");
    await finish();
    await expect(paragraph.locator("span[data-block]")).toHaveCount(0);
    expect(await selected()).toBe(" middle ");
  } finally {
    await win.close();
  }
});

test("closing emphasis and links does not replay the selected words @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await win.page.addInitScript(recordWordFades);
    const { write, finish, row } = await streamedReply(page, server.origin);
    const markdown = row.locator(".markdown-message");
    await write("Read **before");
    await expect(markdown).toHaveText("Read **before");
    await selectInRun(markdown, "before");
    await write("** and [after");
    await expect(markdown.locator("strong")).toHaveText("before");
    expect((await fadedWords(page)).filter(word => word === "before")).toHaveLength(1);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("before");
    await selectInRun(markdown, "after");
    await write("](https://example.org) today.");
    await expect(markdown.getByRole("link", { name: "after" })).toHaveAttribute("href", "https://example.org");
    expect((await fadedWords(page)).filter(word => word === "after")).toHaveLength(1);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("after");
    await finish();
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("after");
  } finally {
    await win.close();
  }
});

test("applied instructions keep their place before a new heading and change the copy range through reload @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { write, emit, finish, row, copied, save } = await streamedReply(win.page, win.server.origin);
    const original = "原范围 👩‍🔬。";
    const note = "核对新范围。";
    const answer = "## 修订结论\n\n保留副本。";
    const record = { id: crypto.randomUUID(), state: "applied" as const, text: "改用副本", textOffset: original.length,
      pictureCount: 0, reasoningOffset: 0, toolCount: 0, started: [] };
    await write(original);
    await expect(row.locator(".markdown-message")).toHaveText(original);
    await emit([{ type: "text-end", id: "a" }, { type: "finish-step" },
      { type: "data-turn-steering", transient: true, data: { target: crypto.randomUUID(), records: [record], open: true } },
      { type: "start-step" }, { type: "text-start", id: "b" }]);
    await write(note, "b");
    await emit(nextStep("b", "c"));
    await write(answer, "c");
    await expect(row.locator(".markdown-message, [data-steering-id]")).toHaveText([original, record.text, note, /修订结论\s*保留副本。/]);
    await expect(row.locator("h2")).toHaveText("修订结论");
    await save({ text: original + note + answer, tools: [readReceipt("b")], completion: { delivery: "reported" },
      steps: [{ calls: [], text: original }, { calls: ["b"], text: note }, { calls: [], text: answer }], steering: [record] });
    await finish("c");
    const verify = async () => {
      await expect(row.locator("[data-steering-id]")).toHaveText(record.text);
      await expect(row.locator(".markdown-message").first()).toBeVisible();
      await expect(row.getByRole("button", { name: "先前输出" })).toHaveAttribute("aria-expanded", "false");
      await expect(row.locator(".markdown-message").nth(1)).toHaveAttribute("hidden", "until-found");
      await expect(row.locator("h2")).toHaveText("修订结论");
      await row.getByRole("button", { name: "复制这条回答" }).click();
      expect(await copied()).toBe(answer);
      await copyFullReply(row);
      expect(await copied()).toBe([original, note, answer].join("\n\n"));
    };
    await verify();
    await win.page.reload();
    await verify();
  } finally {
    await win.close();
  }
});

test("interleaved text does not animate a previously visible suffix twice @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    await win.page.addInitScript(recordWordFades);
    const { write, emit, row, finish } = await streamedReply(win.page, win.server.origin);
    await emit([{ type: "text-start", id: "b" }]);
    await write("Visible already.", "b");
    const markdown = row.locator(".markdown-message");
    const initial = ["Visible", "already."];
    await expect.poll(() => fadedWords(win.page)).toEqual(initial);
    await write("An earlier paragraph arrived late. ");
    await expect(markdown).toHaveText("An earlier paragraph arrived late. Visible already.");
    expect(await fadedWords(win.page)).toEqual(initial);
    await emit([{ type: "text-end", id: "a" }]);
    await write(" Next.", "b");
    await expect.poll(() => fadedWords(win.page)).toEqual([...initial, "Next."]);
    await finish("b");
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await win.page.evaluate(wordHighlights)).toEqual([]);
  } finally {
    await win.close();
  }
});

for (const together of [false, true]) test(`late commentary keeps a visible answer in its own section (simultaneous append=${together}) @desktop`, async () => {
  const win = await startDesktopWindow("performance");
  try {
    await win.page.addInitScript(recordWordFades);
    const { write, emit, row, finish } = await streamedReply(win.page, win.server.origin);
    await emit([{ type: "text-start", id: "b" }]);
    await write("Known answer", "b");
    const initial = ["Known", "answer"];
    await expect.poll(() => fadedWords(win.page)).toEqual(initial);
    await selectInRun(row, "answer");
    const progress = "Known answer or clarification? ".repeat(6).trimEnd();
    const providerMetadata = { riaDisplay: { phase: "commentary" } };
    await emit([{ type: "text-delta", id: "a", delta: progress, providerMetadata },
      { type: "text-end", id: "a", providerMetadata },
      ...(together ? [{ type: "text-delta", id: "b", delta: " Next." }] : [])]);
    const sections = row.locator(".markdown-message");
    await expect(sections).toHaveText([progress, together ? "Known answer Next." : "Known answer"]);
    expect(await win.page.evaluate(() => getSelection()?.toString())).toBe("answer");
    expect(await sections.last().evaluate(el => el.contains(getSelection()?.anchorNode ?? null))).toBe(true);
    if (!together) {
      expect(await fadedWords(win.page)).toEqual(initial);
      await write(" Next.", "b");
    }
    await expect.poll(() => fadedWords(win.page)).toEqual([...initial, "Next."]);
    await finish("b");
    await expect(row.locator("span[data-block]")).toHaveCount(0);
  } finally {
    await win.close();
  }
});

for (const nextPart of [false, true]) test(`an earlier part sharing the answer prefix preserves the selection (new part=${nextPart}) @desktop`, async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await page.addInitScript(recordWordFades);
    const { write, emit, row, finish } = await streamedReply(page, server.origin);
    await emit([{ type: "text-start", id: "b" }]);
    await write("Known answer", "b");
    const initial = ["Known", "answer"];
    await expect.poll(() => fadedWords(page)).toEqual(initial);
    await selectInRun(row, "answer");
    const raw = nextPart ? "**Known** answer or clarification? ".repeat(24) : "Known answer or clarification? ".repeat(6);
    const earlier = raw.replaceAll("**", "");
    await write(raw);
    const markdown = row.locator(".markdown-message");
    await expect(markdown).toHaveText(earlier + "Known answer");
    const beforeSelection = () => markdown.evaluate(el => {
      const selection = getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.setEnd(selection.focusNode!, selection.focusOffset);
      return [range.toString(), selection.toString()];
    });
    expect(await beforeSelection()).toEqual([earlier + "Known ", "answer"]);
    expect(await fadedWords(page)).toEqual(initial);
    await emit([{ type: "text-delta", id: "a", delta: "Added later. " },
      { type: "text-end", id: "a" },
      ...(nextPart ? [{ type: "text-end", id: "b" }, { type: "text-start", id: "c" }] : []),
      { type: "text-delta", id: nextPart ? "c" : "b", delta: " Next." }]);
    await expect(markdown).toHaveText(earlier + "Added later. Known answer Next.");
    expect(await beforeSelection()).toEqual([earlier + "Added later. Known ", "answer"]);
    expect(await fadedWords(page)).toEqual([...initial, "Next."]);
    await finish(nextPart ? "c" : "b");
    await expect(markdown.locator("span[data-block]")).toHaveCount(0);
    expect(await beforeSelection()).toEqual([earlier + "Added later. Known ", "answer"]);
  } finally {
    await win.close();
  }
});

test("delayed phases can move a selected answer to its own section without replaying old words @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await win.page.addInitScript(recordWordFades);
    const { write, emit, row, finish } = await streamedReply(page, server.origin);
    const sections = row.locator(".markdown-message");
    await write("Checking. ");
    await emit([{ type: "text-start", id: "b" }]);
    await write("Later answer.", "b");
    await expect(sections).toHaveText("Checking. Later answer.");
    const initial = ["Checking.", "Later", "answer."];
    expect(await fadedWords(page)).toEqual(initial);
    await selectInRun(row, "Later");
    await emit([{ type: "text-end", id: "a", providerMetadata: { riaDisplay: { phase: "commentary" } } }]);
    await expect(sections).toHaveText(["Checking.", "Later answer."]);
    expect(await fadedWords(page)).toEqual(initial);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Later");
    await write(" Extra.", "b");
    await expect.poll(() => fadedWords(page)).toEqual([...initial, "Extra."]);
    await finish("b");
    await expect(row.getByRole("button", { name: "先前输出" })).toHaveAttribute("aria-expanded", "true");
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Later");
  } finally {
    await win.close();
  }
});

test("a simultaneous finish and phase change keeps the selected duplicate in the answer @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    const { write, emit, row } = await streamedReply(page, server.origin);
    await write("结果是：");
    await emit([{ type: "text-start", id: "b" }]);
    await write("结果是：成功", "b");
    const sections = row.locator(".markdown-message");
    await expect(sections).toHaveText("结果是：结果是：成功");
    await selectInRun(row, "结果", false);
    await emit([
      { type: "text-end", id: "a", providerMetadata: { riaDisplay: { phase: "commentary" } } },
      { type: "text-end", id: "b", providerMetadata: { riaDisplay: { phase: "final_answer" } } },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop", messageMetadata: { completion: { delivery: "reported" } } },
    ], true);
    await expect(row.getByRole("button", { name: "先前输出" })).toHaveAttribute("aria-expanded", "true");
    await expect(sections).toHaveText(["结果是：", "结果是：成功"]);
    expect(await sections.last().evaluate(el => el.contains(getSelection()!.anchorNode))).toBe(true);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("结果");
  } finally {
    await win.close();
  }
});

test("late commentary labels and a new answer leave a selected earlier sentence in place @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    const { page, server } = win;
    await win.page.addInitScript(recordWordFades);
    const { write, emit, finish, row } = await streamedReply(page, server.origin);
    await write("Checking the records.");
    const initial = ["Checking", "the", "records."];
    await expect.poll(() => fadedWords(page)).toEqual(initial);
    await selectInRun(row, "Check", false);
    await emit([
      { type: "text-end", id: "a", providerMetadata: { riaDisplay: { phase: "commentary" } } },
      { type: "text-start", id: "b", providerMetadata: { riaDisplay: { phase: "final_answer" } } },
      { type: "text-delta", id: "b", delta: "Final result." },
    ]);
    await expect(row.locator(".markdown-message")).toHaveText(["Checking the records.", "Final result."]);
    expect(await fadedWords(page)).toEqual([...initial, "Final", "result."]);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Check");
    await finish("b");
    await expect(row.getByRole("button", { name: "先前输出" })).toHaveAttribute("aria-expanded", "true");
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Check");
    await expect(row.locator("[data-streaming], span[data-block]")).toHaveCount(0);
  } finally {
    await win.close();
  }
});

test("a visibility change withdraws the marker and only new text fades in after return @desktop", async () => {
  const win = await startDesktopWindow();
  try {
    const { page, desktop, server } = win;
    await win.page.addInitScript(recordWordFades);
    const { row, write, finish } = await streamedReply(page, server.origin);
    const motion = row.locator("span[data-block], [data-streaming]");
    await write("Visible");
    await expect.poll(() => fadedWords(page)).toEqual(["Visible"]);
    // Playwright captures the webContents, so Chromium can keep reporting
    // "visible" even after a real hide. Supply the corresponding page event.
    const setVisible = async (visible: boolean) => {
      const shown = await desktop.evaluate(({ BrowserWindow }, show) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (show) window.show();
        else window.hide();
        return window.isVisible();
      }, visible);
      expect(shown).toBe(visible);
      await page.evaluate(show => {
        Object.defineProperties(document, {
          hidden: { value: !show, configurable: true },
          visibilityState: { value: show ? "visible" : "hidden", configurable: true },
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, shown);
    };
    await setVisible(false);
    await write(" 后台更新");
    await expect(row.locator(".markdown-message")).toHaveText("Visible 后台更新");
    await expect(motion).toHaveCount(0);
    await setVisible(true);
    await expect(motion).toHaveCount(0);
    await write(" returned");
    await expect.poll(() => fadedWords(page)).toEqual(["Visible", "returned"]);
    await finish();
    await expect(motion).toHaveCount(0);
    await expect(row.locator(".markdown-message")).toHaveText("Visible 后台更新 returned");
  } finally {
    await win.close();
  }
});

test("catch-up skips old words and an interruption preserves both the reply and draft composition @desktop", async () => {
  const win = await startDesktopWindow("performance");
  try {
    await win.page.addInitScript(recordWordFades);
    const { write, emit, row, copied, save, draft } = await streamedReply(win.page, win.server.origin);
    const backlog = "第二次收到的文字 👩‍🔬";
    await emit([{ type: "data-turn-replay", transient: true, data: { length: backlog.length + 3, textLength: backlog.length } },
      { type: "text-delta", id: "a", delta: backlog }]);
    await expect(row.locator(".markdown-message")).toHaveText(backlog);
    await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
    await write(" now");
    await expect.poll(() => fadedWords(win.page)).toEqual(["now"]);
    const ime = await win.page.context().newCDPSession(win.page);
    await draft.focus();
    await ime.send("Input.imeSetComposition", { text: "nihao", selectionStart: 5, selectionEnd: 5 });
    await expect(draft).toHaveValue("nihao");
    await emit(nextStep("a", "b"));
    await write("未完成", "b");
    await expect(row.locator(".markdown-message").last()).toHaveText("未完成");
    await save({ text: backlog + " now未完成", tools: [readReceipt("a")],
      steps: [{ calls: ["a"], text: backlog + " now" }, { calls: [], text: "未完成" }],
      completion: { delivery: "stopped", reason: "stopped-by-user" } }, "error");
    await emit([{ type: "abort" }], true);
    await expect(row.getByRole("button", { name: "复制这条回答" })).toBeVisible();
    await expect(row.getByRole("button", { name: "先前输出" })).toHaveCount(0);
    await expect(row.locator(".markdown-message")).toHaveText([backlog + " now", "未完成"]);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("nihao");
    await ime.send("Input.insertText", { text: "你好" });
    await expect(draft).toHaveValue("你好");
    await ime.detach();
    await expect(row.locator("span[data-block], [data-streaming]")).toHaveCount(0);
    await row.getByRole("button", { name: "复制这条回答" }).click();
    expect(await copied()).toBe(backlog + " now\n\n未完成");
  } finally {
    await win.close();
  }
});
