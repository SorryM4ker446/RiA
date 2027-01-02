import { expect, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "./model-fixture";
import { encodePersistedAssistantToolMessage, type PersistedAssistantToolMessagePayload } from "../../src/lib/ai/ui-message";

type Controls = { emit: (events: object[], end: boolean) => void; copied?: string; userId?: string };

/** Gate the renderer on explicit stream events, independently of the model
 * and service. The real desktop session, Markdown and SDK still run. */
export async function streamedReply(page: Page, origin: string) {
  const model = "anthropic/claude-opus-4.6";
  const now = new Date().toISOString();
  // Exercise the normal and reduced-motion paths independently of the host.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const history = [
    { id: "request", role: "user", content: "历史", createdAt: now },
    { id: "existing", role: "assistant", content: "历史记录[^a]\n\n[^a]: 来源", createdAt: now },
  ];
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(model, ["chat"])], { chat: model }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [{ id: "stream", title: "Stream", lastMessageAt: now, messageCount: history.length }] } }));
  await page.route("**/api/conversations/*/runs?*", route => route.fulfill({ json: { data: [] } }));
  const saved: object[] = [];
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [...history, ...saved] } }));
  await page.addInitScript(() => {
    const controls = window as unknown as Controls;
    navigator.clipboard.writeText = async text => { controls.copied = text; };
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      if (path !== "/api/chat") return original(input, init);
      const id = JSON.parse(String(init?.body)).messages.at(-1).id;
      controls.userId = id;
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controls.emit = (events, end) => {
            const data = events.map(part => "data: " + JSON.stringify(part) + "\n\n").join("");
            controller.enqueue(encoder.encode(data + (end ? "data: [DONE]\n\n" : "")));
            if (end) controller.close();
          };
          controls.emit([{ type: "data-submission-saved", data: id, transient: true },
            { type: "start", messageId: "streamed" }, { type: "start-step" }, { type: "text-start", id: "a" }], false);
        },
      }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
    };
  });
  await page.goto(origin + "/chat?conversationId=stream");
  await expect(page.locator('[data-message-id="existing"]')).toBeVisible();
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("开始");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await draft.press("Enter");
  await page.waitForFunction(() => typeof (window as unknown as Controls).emit === "function");
  const row = page.locator('[data-message-id="streamed"]');
  const emit = (events: object[], end = false) => page.evaluate(({ events, end }) => {
    (window as unknown as Controls).emit(events, end);
  }, { events, end });
  return {
    row, draft, emit,
    // The real service commits before publishing an interruption or finish.
    async save(reply: Omit<PersistedAssistantToolMessagePayload, "type">, status = "success") {
      const id = await page.evaluate(() => (window as unknown as Controls).userId);
      saved.push({ id: "question", clientMessageId: id, role: "user", content: "开始", createdAt: now },
        { id: "answer", clientMessageId: "streamed", role: "assistant", status, createdAt: now,
          content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", ...reply }) });
    },
    copied: () => page.evaluate(() => (window as unknown as Controls).copied),
    write: (delta: string, id = "a") => emit([{ type: "text-delta", id, delta }]),
    finish: (id = "a") => emit([{ type: "text-end", id }, { type: "finish-step" },
      { type: "finish", finishReason: "stop", messageMetadata: { completion: { delivery: "reported" } } }], true),
  };
}
