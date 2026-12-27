import { expect, test, type Page, type Route } from "@playwright/test";
import { waitForLayoutAnimations } from "../helpers/layout-watch";

type Note = { line: number; text: string };
type Topic = { id: string; title: string; summary: string; updatedAt: string; notes: Note[] };
const NOW = "2026-10-12T08:00:00.000Z";
const view = (revision: number, topics: Topic[], unsorted: Note[] = [], extra: Record<string, unknown> = {}) => ({ data: {
  content: [...topics.flatMap(topic => topic.notes), ...unsorted].length ? `# MEMORY\n\n## About the user\n${[...topics.flatMap(topic => topic.notes), ...unsorted].map(note => `- ${note.text}`).join("\n")}\n` : "",
  revision, updatedAt: NOW, topics, unsorted, settled: !unsorted.length && topics.every(topic => topic.summary), organizing: false, ...extra,
} });
const hobbies = (notes: string[]): Topic => ({ id: "hobbies", title: "爱好", summary: "绘画和园艺方面的兴趣。", updatedAt: NOW, notes: notes.map((text, index) => ({ line: index + 1, text })) });
const work: Topic = { id: "work", title: "工作", summary: "他们是一名护士。", updatedAt: NOW, notes: [{ line: 3, text: "Works as a nurse in Shanghai." }] };

async function memoryRoute(page: Page, handle: (route: Route, method: string) => Promise<void> | void) {
  await page.route("**/api/memory/document*", route => handle(route, route.request().method()));
}
const openRia = async (page: Page) => {
  await page.goto("/chat?settings=ria");
  return page.getByRole("dialog");
};

test("Your RiA leads to the sorted memory and to MEMORY.md, and is gone from the knowledge page", async ({ page }) => {
  await memoryRoute(page, route => route.fulfill({ json: view(3, [hobbies(["Draws.", "Keeps a garden."]), work]) }));
  await page.goto("/knowledge");
  await expect(page.getByRole("heading", { name: "知识条目", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "长期记忆" })).toHaveCount(0);

  const settings = await openRia(page);
  // The tabs are read once the dialog has drawn them, not while it is still opening.
  await expect(settings.getByRole("tab", { name: "你的 RiA" })).toBeVisible();
  const tabs = await settings.getByRole("tab").allTextContents();
  expect(tabs.indexOf("你的 RiA"), "it follows the application preferences").toBe(tabs.indexOf("应用偏好") + 1);
  await expect(settings).toContainText("2 个主题 · 3 条内容");
  await expect(settings).toContainText("MEMORY.md");
  await page.screenshot({ path: test.info().outputPath("home.png") });

  await settings.getByRole("button", { name: "管理" }).click();
  const row = settings.getByRole("listitem").filter({ hasText: "爱好" });
  await expect(row).toContainText("绘画和园艺方面的兴趣。");
  await expect(row).toContainText("更新于");
  await expect(settings.getByRole("button", { name: "你的 RiA" })).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("topics.png") });

  await row.getByRole("button", { name: /爱好/ }).first().click();
  await expect(settings.getByRole("heading", { name: "爱好" })).toBeVisible();
  await expect(settings.getByText("上次更新")).toBeVisible();
  await expect(settings.getByText("绘画和园艺方面的兴趣。")).toBeVisible();
  await expect(settings.getByText("Keeps a garden.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("topic.png") });
  await settings.getByRole("button", { name: "记忆", exact: true }).click();
  await settings.getByRole("button", { name: "你的 RiA" }).click();

  await settings.getByRole("button", { name: "查看" }).click();
  await expect(settings.getByRole("heading", { name: "MEMORY.md" })).toBeVisible();
  await expect(settings.locator(".memory-source")).toContainText("## About the user");
  await expect(settings.locator(".memory-source")).toContainText("- Works as a nurse in Shanghai.");
  await page.screenshot({ path: test.info().outputPath("source.png") });
});

test("a note is deleted only once the server agrees, and the last one takes its topic and returns to the list", async ({ page }) => {
  let current = view(4, [hobbies(["Draws.", "Keeps a garden."]), work]);
  const deletions: string[] = [];
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await memoryRoute(page, async (route, method) => {
    if (method === "DELETE") {
      deletions.push(new URL(route.request().url()).search);
      if (deletions.length === 1) await held;
      current = deletions.length === 1 ? view(5, [{ ...hobbies(["Keeps a garden."]), title: "", summary: "" }, { ...work, notes: [{ ...work.notes[0], line: 2 }] }]) : view(6, [work]);
    }
    await route.fulfill({ json: current });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await settings.getByRole("listitem").filter({ hasText: "爱好" }).getByRole("button", { name: /爱好/ }).first().click();

  const note = settings.getByRole("listitem").filter({ hasText: "Draws." });
  const next = settings.getByRole("listitem").filter({ hasText: "Keeps a garden." });
  await next.evaluate(element => { (element as HTMLElement).dataset.same = "yes"; });
  await note.hover();
  await note.getByRole("button", { name: "删除这条" }).click();
  await expect.poll(() => deletions.length).toBe(1);
  await expect(note, "nothing leaves before the server has agreed").toBeVisible();
  await expect(next.getByRole("button", { name: "删除这条" })).toBeDisabled();
  release();
  await expect(note).toHaveCount(0);
  expect(deletions).toEqual(["?revision=4&lines=1"]);
  await expect(next, "the rows that stay are the same rows").toHaveAttribute("data-same", "yes");
  await expect(settings.getByRole("heading", { name: "待整理主题 1" })).toBeVisible();
  await expect(settings.getByText("绘画和园艺方面的兴趣。")).toHaveCount(0);

  await next.hover();
  await next.getByRole("button", { name: "删除这条" }).click();
  await expect(settings.getByRole("heading", { name: "记忆", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "你的 RiA" })).toBeFocused();
  await expect(settings.getByRole("listitem").filter({ hasText: "爱好" })).toHaveCount(0);
  await expect(settings.getByRole("listitem").filter({ hasText: "工作" })).toBeVisible();
});

test("a topic is deleted after asking, with all its notes, and everything can be deleted from MEMORY.md", async ({ page }) => {
  let current = view(4, [hobbies(["Draws.", "Paints."]), work]);
  const deletions: string[] = [];
  await memoryRoute(page, async (route, method) => {
    if (method === "DELETE") {
      deletions.push(new URL(route.request().url()).search);
      current = deletions.length === 1 ? view(5, [work]) : view(6, []);
    }
    await route.fulfill({ json: current });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  const row = settings.getByRole("listitem").filter({ hasText: "爱好" });
  await row.hover();
  await row.getByRole("button", { name: "删除主题 爱好" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("其中的 2 条内容");
  await dialog.getByRole("button", { name: "删除" }).click();
  await expect(row).toHaveCount(0);
  expect(deletions).toEqual(["?revision=4&lines=1,2"]);

  await settings.getByRole("button", { name: "你的 RiA" }).click();
  await settings.getByRole("button", { name: "查看" }).click();
  await settings.getByRole("button", { name: "全部删除" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "全部删除" }).click();
  await expect(settings).toContainText("还没有内容");
  expect(deletions.at(-1)).toBe("?revision=5&lines=".slice(0, 11));
  await expect(settings.getByRole("button", { name: "全部删除" })).toHaveCount(0);
});

test("a note can be reworded in place, and leaving the edit does not leave the settings", async ({ page }) => {
  let current = view(4, [hobbies(["Draws."])]);
  const edits: unknown[] = [];
  let refuse = true;
  await memoryRoute(page, async (route, method) => {
    if (method === "PATCH") {
      edits.push(route.request().postDataJSON());
      if (refuse) { refuse = false; return route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "changed" } } }); }
      current = view(5, [{ ...hobbies(["Sketches every day."]), title: "", summary: "" }], [], { organizing: true });
    }
    await route.fulfill({ json: current });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await settings.getByRole("listitem").filter({ hasText: "爱好" }).getByRole("button", { name: /爱好/ }).first().click();

  const note = settings.getByRole("listitem").filter({ hasText: "Draws." });
  await note.hover();
  await note.getByRole("button", { name: "修改这条" }).click();
  const editor = settings.getByRole("textbox", { name: "修改这条" });
  await expect(editor).toBeFocused();
  await editor.fill("Discarded.");
  await editor.press("Escape");
  await expect(settings).toBeVisible();
  await expect(settings.getByText("Draws.")).toBeVisible();
  expect(edits).toEqual([]);

  await note.hover();
  await note.getByRole("button", { name: "修改这条" }).click();
  await editor.fill("Sketches every day.");
  await editor.press("Enter");
  await expect.poll(() => edits.length).toBe(1);
  await expect(settings.getByRole("button", { name: "保存" })).toBeEnabled();
  await expect(editor, "a refused change keeps what was typed").toHaveValue("Sketches every day.");
  await expect(editor, "and the caret stays where it was").toBeFocused();
  await settings.getByRole("button", { name: "保存" }).click();
  await expect(settings.getByText("Sketches every day.")).toBeVisible();
  await expect(editor).toHaveCount(0);
  expect(edits.at(-1)).toEqual({ revision: 4, line: 1, text: "Sketches every day." });
  await expect(settings.getByRole("heading", { name: "待整理主题 1" })).toBeVisible();
  await expect(settings.getByText("爱好", { exact: true })).toHaveCount(0);
  await expect(settings.getByText("绘画和园艺方面的兴趣。")).toHaveCount(0);
  await expect(settings.getByText("摘要"), "a summary that may say the old thing is not shown").toHaveCount(0);
});

test("unsorted notes stay readable, get one try while the page is open, and show when sorting finishes", async ({ page }) => {
  const posts: string[] = [];
  let state: "failing" | "organizing" | "done" = "failing";
  const unsorted = [{ line: 1, text: "Draws." }];
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") {
      expect(new URL(route.request().url()).search).toBe("?revision=2");
      posts.push(state);
      return route.fulfill({ json: state === "failing" ? view(2, [], unsorted) : view(2, [], unsorted, { organizing: true }) });
    }
    if (state === "organizing") { state = "done"; return route.fulfill({ json: view(2, [], unsorted, { organizing: true }) }); }
    return route.fulfill({ json: state === "done" && posts.length > 1 ? view(2, [hobbies(["Draws."])]) : view(2, [], unsorted) });
  });
  const settings = await openRia(page);
  await expect(settings).toContainText("1 条内容 · 主题待整理");
  await expect(settings).toContainText("无需等待主题整理");
  await expect(settings).toContainText("可能产生费用");
  await settings.getByRole("button", { name: "查看" }).click();
  await expect(settings.locator(".memory-source")).toContainText("Draws.");
  await settings.getByRole("button", { name: "你的 RiA" }).click();
  expect(posts, "the overview and raw notes are read-only").toEqual([]);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect.poll(() => posts).toEqual(["failing"]);
  const row = settings.getByRole("listitem").filter({ hasText: "未归类" });
  await expect(row).toContainText("Draws.");
  await expect(row.getByRole("button", { name: /删除主题/ })).toHaveCount(0);
  await row.getByRole("button", { name: /未归类/ }).first().click();
  await expect(settings.getByText("Draws.")).toBeVisible();
  await settings.getByRole("button", { name: "记忆", exact: true }).click();

  await settings.getByRole("button", { name: "你的 RiA" }).click();
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("button", { name: "重新整理" })).toBeVisible();
  await settings.getByRole("tab", { name: "用量", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "用量", exact: true })).toBeVisible();
  await settings.getByRole("tab", { name: "你的 RiA" }).click();
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("button", { name: "重新整理" })).toBeVisible();
  expect(posts).toEqual(["failing"]);
  state = "organizing";
  await settings.getByRole("button", { name: "重新整理" }).click();
  await expect(settings.getByRole("status")).toContainText("正在整理");
  const results = settings.getByRole("button", { name: "查看整理结果" });
  await expect(results, "it checks back while sorting").toBeVisible({ timeout: 15_000 });
  await expect(row).toContainText("Draws.");
  await results.click();
  await expect(settings.getByRole("listitem").filter({ hasText: "爱好" })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(settings.getByRole("status")).toHaveCount(0);
  expect(posts).toEqual(["failing", "organizing"]);
});

test("regrouping keeps the editor and the original detail in place until the reader goes back", async ({ page }) => {
  let release = () => {};
  const sorting = new Promise<void>(resolve => { release = resolve; });
  const unsorted = view(2, [], [{ line: 1, text: "Draws." }]);
  await memoryRoute(page, async (route, method) => {
    if (method !== "POST") return route.fulfill({ json: unsorted });
    await sorting;
    await route.fulfill({ json: view(2, [hobbies(["Draws."])]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await settings.getByRole("button", { name: /未归类/ }).click();
  await settings.getByText("Draws.").hover();
  await settings.getByRole("button", { name: "修改这条" }).click();
  const editor = settings.getByRole("textbox", { name: "修改这条" });
  await editor.fill("Still editing.");
  const response = page.waitForResponse(r => r.url().endsWith("/api/memory/document?revision=2") && r.request().method() === "POST");
  release();
  await (await response).finished();
  await expect(settings.getByRole("status")).toContainText("返回列表即可查看新分组");
  await expect(editor).toHaveValue("Still editing.");
  await expect(editor).toBeFocused();
  await editor.press("Escape");
  await expect(settings.getByRole("heading", { name: "未归类" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "修改这条" })).toBeFocused();
  await expect(settings.getByText("Draws.")).toBeVisible();
  await settings.getByRole("button", { name: "记忆", exact: true }).click();
  await expect(settings.getByRole("button", { name: /爱好/ }).first()).toBeFocused();
});

test("a partial regroup preserves the scrolled list and keyboard focus until explicitly viewed", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 600 });
  const topics = Array.from({ length: 24 }, (_, i) => ({
    id: String(i), title: `主题 ${i + 1}`, summary: `第 ${i + 1} 条摘要`, updatedAt: NOW, notes: [{ line: i + 1, text: `Note ${i + 1}.` }],
  }));
  const pending = view(3, topics, [{ line: 25, text: "Still here." }]);
  const partial = view(3, [...topics].reverse(), pending.data.unsorted, { content: pending.data.content });
  let finish = () => {};
  const held = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") { calls++; await held; }
    await route.fulfill({ json: calls ? partial : pending });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("status")).toContainText("正在整理");
  const last = settings.getByRole("button", { name: /^主题 24 / });
  await waitForLayoutAnimations(settings);
  await last.evaluate(element => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
    (element as HTMLElement).focus({ preventScroll: true });
  });
  const position = () => last.evaluate(element => ({
    y: element.getBoundingClientRect().top,
    top: element.closest(".settings-window-panel")!.scrollTop,
    overflow: element.scrollWidth > element.clientWidth,
  }));
  const before = await position();
  expect(before.top).toBeGreaterThan(0);
  expect(before.overflow).toBe(false);
  finish();
  const results = settings.getByRole("button", { name: "查看整理结果" });
  await expect(results).toBeVisible();
  await expect(last).toBeFocused();
  expect(await position()).toEqual(before);
  await expect(settings.getByRole("listitem").first()).toContainText("第 1 条摘要");
  await results.click();
  await expect(settings.getByRole("listitem").first()).toContainText("第 24 条摘要");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  await expect(settings.getByText("未归类")).toBeVisible();
  await expect(settings.getByRole("button", { name: "重新整理" })).toBeVisible();
  expect(calls).toBe(1);
});

test("a saved note stays in its open group and deleting another line uses the accepted revision", async ({ page }) => {
  const before = view(2, [], [{ line: 1, text: "Draws." }, { line: 2, text: "Paints." }]);
  const requests: unknown[] = [];
  await memoryRoute(page, async (route, method) => {
    if (method === "GET") return route.fulfill({ json: before });
    if (method === "POST") return route.fulfill({ json: view(2, [hobbies(["Draws.", "Paints."])]) });
    if (method === "PATCH") {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: view(3, [{ ...hobbies(["Draws.", "Sketches."]), summary: "" }]) });
    }
    requests.push(new URL(route.request().url()).search);
    return route.fulfill({ json: view(4, [hobbies(["Sketches."])]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("button", { name: "查看整理结果" })).toBeVisible();
  await settings.getByRole("button", { name: /未归类/ }).click();
  await settings.getByRole("button", { name: "修改这条" }).last().click();
  const editor = settings.getByRole("textbox", { name: "修改这条" });
  await editor.fill("Sketches.");
  await editor.press("Enter");
  await expect(settings.getByText("Sketches.")).toBeVisible();
  await expect(settings.getByRole("heading", { name: "未归类" })).toBeVisible();
  await settings.getByRole("button", { name: "删除这条" }).first().click();
  await expect(settings.getByText("Draws.")).toHaveCount(0);
  await expect(settings.getByText("Sketches.")).toBeVisible();
  expect(requests).toEqual([{ revision: 2, line: 2, text: "Sketches." }, "?revision=3&lines=1"]);
  await settings.getByRole("button", { name: "记忆", exact: true }).click();
  await expect(settings.getByRole("button", { name: /^爱好/ })).toBeFocused();
});

test("a failed poll can be refreshed without paying for another sort or discarding the list", async ({ page }) => {
  let posts = 0, failed = false;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") posts++;
    else if (posts && !failed) { failed = true; return route.fulfill({ status: 503, json: {} }); }
    await route.fulfill({ json: failed ? view(2, [hobbies(["Draws."])]) : view(2, [], [{ line: 1, text: "Draws." }], { organizing: !!posts }) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("status")).toContainText("刷新失败");
  await settings.getByRole("button", { name: "重试" }).click();
  await expect(settings.getByRole("button", { name: "查看整理结果" })).toBeVisible();
  await expect(settings.getByText("未归类")).toBeVisible();
  expect(posts).toBe(1);
});

test("deleting a displayed group uses the lines the reader confirmed even after a merge", async ({ page }) => {
  const before = view(3, [hobbies(["Draws."])], [{ line: 2, text: "Paints." }]);
  let deletion = "";
  await memoryRoute(page, async (route, method) => {
    if (method === "DELETE") {
      deletion = new URL(route.request().url()).search;
      return route.fulfill({ json: view(4, [{ ...hobbies(["Paints."]), summary: "" }]) });
    }
    await route.fulfill({ json: method === "GET" ? before : view(3, [hobbies(["Draws.", "Paints."])]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("button", { name: "查看整理结果" })).toBeVisible();
  await settings.getByRole("button", { name: "删除主题 爱好" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("其中的 1 条内容");
  await dialog.getByRole("button", { name: "删除" }).click();
  await expect(settings.getByText("未归类")).toHaveCount(0);
  await expect(settings.getByRole("button", { name: /^爱好/ })).toContainText("Paints.");
  expect(deletion).toBe("?revision=3&lines=1");
});

test("a conflict keeps the draft available without saving over a different line", async ({ page }) => {
  let writes = 0;
  await memoryRoute(page, async (route, method) => {
    if (method === "PATCH") {
      writes++;
      return route.fulfill({ status: 409, json: { error: { code: "CONFLICT" } } });
    }
    return route.fulfill({ json: writes ? view(5, [hobbies(["Paints."])]) : view(4, [hobbies(["Draws."])]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await settings.getByRole("button", { name: /爱好/ }).first().click();
  await settings.getByText("Draws.").hover();
  await settings.getByRole("button", { name: "修改这条" }).click();
  const editor = settings.getByRole("textbox", { name: "修改这条" });
  await editor.fill("My draft.");
  await editor.press("Enter");
  await expect(settings.getByText(/请复制草稿/)).toBeVisible();
  await expect(editor).toHaveValue("My draft.");
  await expect(settings.getByRole("button", { name: "保存" })).toBeDisabled();
  await editor.press("Enter");
  await editor.press("Escape");
  await expect(settings.getByText("Paints.")).toBeVisible();
  expect(writes).toBe(1);
});

test("a slow check includes new notes even when the reader has already opened a detail", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const before = view(1, [], [{ line: 1, text: "Draws." }]);
  const posts: string[] = [];
  let reads = 0;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") {
      posts.push(new URL(route.request().url()).search);
      return route.fulfill({ json: view(2, [hobbies(["Draws.", "New."])]) });
    }
    if (++reads === 1) return route.fulfill({ json: before });
    await held;
    await route.fulfill({ json: view(2, [], [...before.data.unsorted, { line: 2, text: "New." }]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("status")).toContainText("正在整理");
  await expect(settings.getByRole("button", { name: "重新整理" })).toHaveCount(0);
  await settings.getByRole("button", { name: /未归类/ }).click();
  await expect(settings.getByRole("status")).toContainText("正在整理");
  expect(posts).toEqual([]);
  release();
  await expect(settings.getByRole("status")).toContainText("返回列表即可查看新分组");
  await expect(settings.getByText("New.")).toBeVisible();
  expect(posts).toEqual(["?revision=2"]);
});

for (const late of ["GET", "POST"]) test(`a late ${late} from a previous settings tab cannot undo a newer attempt or show an error`, async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const posts: string[] = [];
  let revision = 1, delay = false;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") posts.push(new URL(route.request().url()).search);
    if (delay && revision === 1 && method === late) {
      await held;
      if (late === "POST") return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: view(1, [], [{ line: 1, text: "Old." }], { organizing: true }) });
    }
    await route.fulfill({ json: view(revision, [], [{ line: 1, text: revision === 1 ? "Old." : "New." }]) });
  });
  const settings = await openRia(page);
  const manage = settings.getByRole("button", { name: "管理" });
  await expect(manage).toBeVisible();
  delay = true;
  const pending = page.waitForRequest(r => r.method() === late && new URL(r.url()).pathname === "/api/memory/document");
  await manage.click();
  await pending;
  await settings.getByRole("tab", { name: "用量", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "用量", exact: true })).toBeVisible();
  revision = 2;
  await settings.getByRole("tab", { name: "你的 RiA" }).click();
  await manage.click();
  const retry = settings.getByRole("button", { name: "重新整理" });
  await expect(retry).toBeVisible();
  const response = page.waitForResponse(r => r.request().method() === late && new URL(r.url()).pathname === "/api/memory/document");
  release();
  await (await response).finished();
  await settings.getByRole("button", { name: "你的 RiA" }).click();
  await manage.click();
  await expect(retry).toBeVisible();
  await expect(settings.getByRole("button", { name: /未归类/ })).toContainText("New.");
  await expect(page.getByText("没能开始整理，请检查模型设置。")).toHaveCount(0);
  expect(posts).toEqual(late === "GET" ? ["?revision=2"] : ["?revision=1", "?revision=2"]);
});

test("leaving Manage during a refresh cannot start sorting a newly arrived note", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, posts = 0;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") posts++;
    if (++reads === 1) return route.fulfill({ json: view(1, [hobbies(["Draws."])]) });
    await held;
    return route.fulfill({ json: view(2, [hobbies(["Draws."])], [{ line: 2, text: "New." }]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect.poll(() => reads).toBe(2);
  await settings.getByRole("button", { name: "你的 RiA" }).click();
  release();
  await expect(settings).toContainText("2 条内容 · 主题待整理");
  expect(posts).toBe(0);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect.poll(() => posts).toBe(1);
});

test("reopening Manage supersedes a slow check without sorting the same revision twice", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, posts = 0;
  await memoryRoute(page, async (route, method) => {
    if (method === "POST") posts++;
    else {
      reads++;
      if (reads === 1) return route.fulfill({ json: view(0, []) });
      if (reads === 2) { await held; return route.fulfill({ json: view(0, []) }); }
    }
    await route.fulfill({ json: view(1, [], [{ line: 1, text: "New." }]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect.poll(() => reads).toBe(2);
  await settings.getByRole("button", { name: "你的 RiA" }).click();
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByRole("button", { name: "重新整理" })).toBeVisible();
  const slow = page.waitForResponse(response => response.url().endsWith("/api/memory/document") && response.request().method() === "GET");
  release();
  await (await slow).finished();
  await expect(settings.getByRole("button", { name: /未归类/ })).toContainText("New.");
  expect(posts).toBe(1);
});

test("a failed refresh of an empty overview is recoverable without a paid retry", async ({ page }) => {
  let reads = 0;
  await memoryRoute(page, async (route, method) => {
    expect(method).toBe("GET");
    if (++reads === 2) return route.fulfill({ status: 503, json: {} });
    await route.fulfill({ json: reads === 1 ? view(0, []) : view(1, [hobbies(["Draws."])]) });
  });
  const settings = await openRia(page);
  await settings.getByRole("button", { name: "管理" }).click();
  await expect(settings.getByText("没能读取记忆。")).toBeVisible();
  await settings.getByRole("button", { name: "重试" }).click();
  await expect(settings.getByRole("button", { name: /^爱好/ })).toBeVisible();
});

test("a deletion the server refuses leaves the note in place, and a failed read can be tried again", async ({ page }) => {
  let refused = false;
  let readFails = true;
  await memoryRoute(page, async (route, method) => {
    if (method === "DELETE") {
      refused = true;
      return route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "changed" } } });
    }
    expect(method).toBe("GET");
    if (readFails) return route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "down" } } });
    return route.fulfill({ json: refused ? view(8, [hobbies(["Draws.", "Added while you were looking."])]) : view(7, [hobbies(["Draws."])]) });
  });
  const settings = await openRia(page);
  await expect(settings).toContainText("没能读取记忆");
  await expect(settings.getByRole("button", { name: "管理" })).toHaveCount(0);
  readFails = false;
  await settings.getByRole("button", { name: "重试" }).click();

  await settings.getByRole("button", { name: "管理" }).click();
  await settings.getByRole("listitem").filter({ hasText: "爱好" }).getByRole("button", { name: /爱好/ }).first().click();
  const note = settings.getByRole("listitem").filter({ hasText: "Draws." });
  await note.hover();
  await note.getByRole("button", { name: "删除这条" }).click();
  await expect(settings.getByRole("listitem").filter({ hasText: "Added while you were looking." }), "it shows what is there now").toBeVisible();
  await expect(note).toBeVisible();
  expect((await note.boundingBox())?.height).toBeGreaterThan(20);
});
