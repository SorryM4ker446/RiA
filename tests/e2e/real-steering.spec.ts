import { randomUUID } from "node:crypto";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { browserApi, browserData } from "../helpers/browser-api";
import { echoSchema, startExtensionService } from "../helpers/extension-service";
import { expect, test } from "../helpers/real-model";

test("a correction during a live lookup changes the same answer without repeating the lookup @real", async ({ page, real }) => {
  const service = await startExtensionService();
  try {
    const api = real.origin + "/api";
    expect((await browserApi(page, api + "/approval-preferences", "PUT", { defaultRule: "full" })).status).toBe(200);
    const created = await browserApi(page, api + "/extensions", "POST", {
      name: "Parcel lookup",
      config: { type: "http", url: service.origin + "/http", method: "POST",
        description: "Look up a parcel by tracking number (text). Returns depot and receipt.", inputSchema: echoSchema },
    });
    expect(created.status).toBe(201);
    const extension = api + "/extensions/" + created.body.data.id;
    const tested = await browserApi(page, extension + "/test", "POST", { revision: created.body.data.revision });
    expect(tested.status).toBe(200);
    const enabled = await browserApi(page, extension, "PATCH", {
      revision: tested.body.data.revision, enabled: true,
      tools: tested.body.data.tools.map((tool: { name: string }) => tool.name),
    });
    expect(enabled.status).toBe(200);
    const chat = await browserApi(page, api + "/conversations", "POST", { title: "Parcel tracking" });
    expect(chat.status).toBe(201);
    const id = chat.body.data.id;
    await page.goto(real.origin + "/chat?conversationId=" + id);

    // Hold only the business response. A probe should never satisfy this gate.
    service.state.onCall = () => { service.state.hold = true; };
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("Use Parcel lookup once for tracking number PK-493. Reply only with the depot name.");
    await draft.press("Enter");
    await expect.poll(() => service.state.held.length, { timeout: 60_000 }).toBe(1);
    expect(service.state.calls.map(call => call.args)).toEqual([{ text: "PK-493" }]);
    const correction = "Change the answer to only the receipt code from this lookup. Do not look it up again.";
    await draft.fill(correction);
    await page.getByRole("button", { name: "引导当前任务", exact: true }).click();
    await expect(page.getByText("等待引导生效")).toBeVisible();
    const receipt = "RC-" + randomUUID().slice(0, 8);
    service.state.hold = false;
    const response = service.state.held[0];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ depot: "Riverside", receipt }));

    const url = api + "/conversations/" + id;
    await expect.poll(async () => (await browserData(page, url)).answering, { timeout: 120_000 }).toBe(false);
    const messages = await browserData(page, url + "/messages") as { role: string; content: string }[];
    expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
    const saved = decodePersistedAssistantToolMessage(messages[1].content);
    expect(saved?.steering).toEqual([expect.objectContaining({ text: correction, state: "applied" })]);
    expect(saved?.text.trim()).toBe(receipt);
    expect(service.state.calls).toHaveLength(1);
    await page.reload();
    const answer = page.locator('[data-message-role="assistant"]');
    await expect(answer.locator("[data-steering-id]")).toHaveText([correction]);
    await expect(answer.locator(".markdown-message").last()).toHaveText(receipt);
  } finally {
    await service.close();
  }
});
