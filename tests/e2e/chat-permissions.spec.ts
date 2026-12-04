import { expect, test as base, type Page } from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { browserApi, browserData } from "../helpers/browser-api";
import { expectEased, waitForLayoutAnimations, watchLayout } from "../helpers/layout-watch";

type App = Awaited<ReturnType<typeof startStandaloneServer>> & { folder: string };
const test = base.extend<{ app: App }>({ app: async ({}, provide) => {
  const runtime = await startStandaloneServer();
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-chat-permissions-")));
  try { await provide({ ...runtime, folder }); } finally {
    await runtime.close();
    if (dirname(folder) !== realpathSync.native(tmpdir()) || !basename(folder).startsWith("ria-chat-permissions-")) throw new Error("Unexpected permissions test directory");
    rmSync(folder, { recursive: true, force: true });
  }
} });

async function desktop(page: Page, app: App) {
  await page.addInitScript(folder => {
    Object.defineProperty(window, "riaDesktop", { value: {
      chooseFolder: async () => {
        const calls = Number(sessionStorage.getItem("folder-dialog-calls") ?? 0);
        sessionStorage.setItem("folder-dialog-calls", String(calls + 1));
        return calls === 0 ? { canceled: true } : { canceled: false, path: folder };
      },
      getSettings: async () => ({ hasOpenrouterApiKey: false, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "Control+Shift+Space", windowBounds: null }),
      getRuntimeInfo: async () => ({ appVersion: "0.1.3", packaged: false, dataDirectory: "fixture/data", mediaDirectory: "fixture/media", logFile: "fixture/log" }),
    } });
  }, app.folder);
  await openWorkspace(page, app.origin);
}

test("chat permissions grant a directory without sending the draft, offer its terminal at once, and let the conversation choose its folder and approval rule", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  let chatRequests = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/chat" && request.method() === "POST") chatRequests++; });
  await page.setViewportSize({ width: 1440, height: 960 });
  await desktop(page, app);
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "目录授权验证" })).body.data;
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const draft = page.getByPlaceholder(/输入你的问题/);
  await draft.fill("保留这段尚未发送的草稿");
  const terminalAvailable = async () => (await browserData(page, "/api/tools?mode=chat")).find((tool: { id: string }) => tool.id === "runTerminalCommand").available;
  expect(await terminalAvailable()).toBe(false);
  // The folders are managed from the workspace picker; the conversation's
  // approval rule sits in the composer, beside the context ring.
  const trigger = page.getByRole("button", { name: /选择工作区|工作区：/ }).first();
  await expect(page.getByRole("button", { name: "工作区权限", exact: true })).toHaveCount(0);
  const composerRule = page.locator(".composer-surface").getByRole("button", { name: "审批规则：询问", exact: true });
  await expect(composerRule).toBeVisible();
  // The row eases in with the page, so the two are compared once it has settled.
  await expect.poll(async () => (await trigger.boundingBox())!.y === (await page.getByRole("button", { name: "执行记录", exact: true }).boundingBox())!.y).toBe(true);
  const records = await page.getByRole("button", { name: "执行记录", exact: true }).boundingBox();
  const permissions = await trigger.boundingBox();
  expect(records!.x).toBeGreaterThanOrEqual(permissions!.x + permissions!.width);
  await page.screenshot({ path: join(tmpdir(), "ria-chat-permissions-entry.png"), animations: "disabled" });
  await trigger.click();
  await page.getByRole("menuitem", { name: "管理文件夹…", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "工作区权限", exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveCSS("animation-name", "sheet-in");
  await expect(sheet.getByText(/授权可作为工作区的本地目录/)).toBeVisible();
  await sheet.getByRole("button", { name: "选择目录", exact: true }).click();
  await expect(sheet.getByLabel("目录路径", { exact: true })).toHaveValue("");
  expect(await browserData(page, "/api/directory-grants")).toHaveLength(0);
  await sheet.getByRole("button", { name: "选择目录", exact: true }).click();
  await expect(sheet.getByLabel("目录路径", { exact: true })).toHaveValue(app.folder);
  expect(await browserData(page, "/api/directory-grants")).toHaveLength(0);
  // Adding the folder is the whole permission: what runs there is said where it is added.
  await expect(sheet.getByText(/工作目录不是文件访问沙箱/)).toBeVisible();
  await sheet.getByLabel("目录路径", { exact: true }).press("Enter");
  await expect(sheet.getByRole("button", { name: "撤销", exact: true })).toBeVisible();
  const [grant] = await browserData(page, "/api/directory-grants");
  expect(Object.hasOwn(grant, "terminalEnabled")).toBe(false);
  expect(await terminalAvailable()).toBe(true);
  expect(chatRequests).toBe(0);
  await expect(sheet.getByRole("button", { name: "开启终端", exact: true })).toHaveCount(0);
  await page.screenshot({ path: join(tmpdir(), "ria-chat-permissions-desktop.png"), animations: "disabled" });
  await page.getByRole("button", { name: "关闭工作区权限", exact: true }).click();
  await expect(trigger).toBeFocused();
  await expect(draft).toHaveValue("保留这段尚未发送的草稿");
  // Authorizing does not select: the conversation chooses its one workspace separately.
  const picker = page.getByRole("button", { name: "工作区：选择工作区", exact: true });
  const pickerBox = (await picker.boundingBox())!;
  expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual((await page.getByRole("button", { name: "执行记录", exact: true }).boundingBox())!.x);
  expect((await browserData(page, `/api/conversations/${chat.id}`)).workspaceGrantId).toBeNull();
  // Until the switch has settled a send is refused, so the button says so rather than swallowing the click.
  let releaseList!: () => void;
  const listHeld = new Promise<void>(resolve => { releaseList = resolve; });
  await page.route("**/api/conversations", async route => { if (route.request().method() === "GET") await listHeld; await route.continue(); });
  await picker.click();
  await page.getByRole("menuitemradio").filter({ hasText: app.folder }).click();
  await expect(page.getByRole("button", { name: `工作区：${basename(app.folder)}`, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  // Released, the route passes every later request straight through.
  releaseList();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  // The confirmation appears in the bottom-right corner, above the composer it would otherwise cover, and lets clicks through.
  const toast = page.getByRole("region", { name: "通知", exact: true }).locator(".toast").last();
  await expect(toast.locator(".toast-text")).toHaveText(`已切换到 ${basename(app.folder)}`);
  const composer = (await page.locator(".composer-surface").boundingBox())!;
  await expect.poll(async () => {
    const box = (await toast.boundingBox())!;
    const viewport = page.viewportSize()!;
    // A plain note has the one compact width every plain note has.
    return Math.abs(viewport.width - (box.x + box.width) - 20) <= 1 && box.y + box.height <= composer.y && Math.round(box.width) === 280;
  }).toBe(true);
  await expect(toast).toHaveCSS("pointer-events", "none");
  expect((await browserData(page, `/api/conversations/${chat.id}`)).workspaceGrantId).toBe(grant.id);
  await expect(draft).toHaveValue("保留这段尚未发送的草稿");
  // Beside the folder, the conversation's approval rule: ask, until changed here.
  // It was there before a folder was chosen; choosing one leaves it as it was.
  const rule = page.getByRole("button", { name: "审批规则：询问", exact: true });
  await expect(rule).toBeVisible();
  await rule.click();
  await page.getByRole("menuitemradio").filter({ hasText: "完全访问" }).click();
  await expect(page.getByRole("button", { name: "审批规则：完全访问", exact: true })).toBeVisible();
  expect((await browserData(page, `/api/conversations/${chat.id}`)).approvalRule).toBe("full");
  await expect(draft).toHaveValue("保留这段尚未发送的草稿");
  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  await page.getByRole("menuitem", { name: "管理文件夹…", exact: true }).click();
  await expect(sheet).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await sheet.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-chat-permissions-mobile.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await trigger.click();
  await page.getByRole("menuitem", { name: "管理文件夹…", exact: true }).click();
  await expect(sheet).toHaveCSS("animation-name", "none");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  // Settings holds the rule new conversations start with; this conversation keeps its own.
  await page.goto(`${app.origin}/settings`);
  await page.getByRole("tab", { name: "工作区权限", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "新对话的审批规则", exact: true })).toContainText("询问");
  await page.goto(`${app.origin}/chat`);
  await expect(page.getByRole("button", { name: "审批规则：完全访问", exact: true })).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await trigger.click();
  await page.getByRole("menuitem", { name: "管理文件夹…", exact: true }).click();
  const revoke = sheet.getByRole("button", { name: "撤销", exact: true });
  // Wait for the grant list to replace its loading row before measuring the removal.
  await expect(revoke).toBeVisible();
  await waitForLayoutAnimations(sheet);
  // Follow the form below the list frame by frame while the last folder is withdrawn.
  const layout = await watchLayout(page, { form: sheet.locator("form").last() });
  await layout.read();
  await revoke.click();
  // A withdrawn folder is removed from the list rather than kept as history.
  await expect(sheet.getByRole("list", { name: "目录授权", exact: true })).toHaveCount(0);
  await expect(sheet.getByText("还没有授权任何目录，助手目前读不到本机文件。")).toBeVisible();
  await waitForLayoutAnimations(sheet);
  const frames = (await layout.read()).frames.form;
  const folded = frames.findIndex(frame => frame.top === Math.min(...frames.map(box => box.top)));
  // The row folds away and nothing below snaps into place: the form rises over time, not in one frame.
  expectEased({ frames: { form: frames.slice(0, folded + 1) }, shifts: [] }, "form", "top", { atLeast: 40 });
  // Once the row has gone, the empty note opens over time instead of landing at full height.
  expectEased({ frames: { form: frames.slice(folded) }, shifts: [] }, "form", "top", { atLeast: 8, overMs: 60 });
  await expect(sheet.getByText(/已撤销/)).toHaveCount(0);
  expect(await browserData(page, "/api/directory-grants")).toHaveLength(0);
  await page.keyboard.press("Escape");
  // Withdrawing the folder also clears it as this conversation's workspace.
  await expect(page.getByRole("button", { name: "工作区：选择工作区", exact: true })).toBeVisible();
  expect((await browserData(page, `/api/conversations/${chat.id}`)).workspaceGrantId).toBeNull();
  expect(await terminalAvailable()).toBe(false);
  expect(chatRequests).toBe(0);
  expect(errors).toEqual([]);
});

test("failed directory authorization retains the entered path and chat draft and can be retried explicitly", async ({ page, app }) => {
  await desktop(page, app);
  const draft = page.getByPlaceholder(/输入你的问题/);
  await draft.fill("授权失败也不要发送这段文字");
  await page.getByRole("button", { name: /选择工作区|工作区：/ }).first().click();
  await page.getByRole("menuitem", { name: "管理文件夹…", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "工作区权限", exact: true });
  await page.route("**/api/directory-grants", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "测试中的授权服务暂不可用" } }) });
  });
  await sheet.getByLabel("目录路径", { exact: true }).fill(app.folder);
  await sheet.getByRole("button", { name: "授权", exact: true }).click();
  await expect(sheet.getByRole("alert")).toContainText("测试中的授权服务暂不可用");
  await expect(sheet.getByLabel("目录路径", { exact: true })).toHaveValue(app.folder);
  expect(await browserData(page, "/api/directory-grants")).toHaveLength(0);
  await page.unroute("**/api/directory-grants");
  await sheet.getByRole("button", { name: "授权", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "撤销", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(draft).toHaveValue("授权失败也不要发送这段文字");
});
