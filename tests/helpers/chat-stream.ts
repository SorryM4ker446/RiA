import type { Page } from "@playwright/test";

type ChatStreamWindow = Window & { chatStreamCompletions?: Promise<string | undefined>[]; continuationHeld?: boolean; releaseContinuation?: () => void };

export async function trackChatStreams(page: Page, holdContinuation = false) {
  await page.evaluate(hold => {
    const original = window.fetch.bind(window);
    const state = window as ChatStreamWindow;
    const completions: Promise<string | undefined>[] = [];
    state.chatStreamCompletions = completions;
    const gate = new Promise<void>(resolve => { state.releaseContinuation = resolve; });
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const chat = new URL(url, location.href).pathname === "/api/chat" && (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
      if (!chat) return original(input, init);
      const request = completions.length + 1;
      let finish!: (errorBody?: string) => void;
      completions.push(new Promise<string | undefined>(resolve => { finish = resolve; }));
      const response = await original(input, init);
      if (!response.body) { finish(); return response; }
      // Chromium can discard a refused request's body before Playwright reads
      // it. Capture only errors as the app consumes them, leaving SSE unbuffered.
      const decoder = response.ok ? undefined : new TextDecoder();
      let errorText = "";
      return new Response(response.body.pipeThrough(new TransformStream({
        transform: decoder && ((chunk, controller) => {
          errorText += decoder.decode(chunk, { stream: true });
          controller.enqueue(chunk);
        }),
        async flush() {
          if (hold && request === 2) {
            state.continuationHeld = true;
            await gate;
          }
          finish(decoder && errorText + decoder.decode());
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers });
    };
  }, holdContinuation);
}

export async function waitForChatStream(page: Page, request = 1) {
  // Chromium does not reliably report loadingFinished for an SSE response.
  // A click can return before the composer sends the request.
  const index = request - 1;
  await page.waitForFunction(i => Boolean((window as ChatStreamWindow).chatStreamCompletions?.[i]), index);
  return page.evaluate(i => (window as ChatStreamWindow).chatStreamCompletions![i], index);
}

export async function readChatError(page: Page, request = 1) {
  const body = await waitForChatStream(page, request);
  if (body === undefined) throw new Error("Expected a chat error response body");
  return JSON.parse(body);
}

export async function isContinuationHeld(page: Page) {
  return page.evaluate(() => (window as ChatStreamWindow).continuationHeld === true);
}

export async function releaseContinuation(page: Page) {
  await page.evaluate(() => (window as ChatStreamWindow).releaseContinuation?.());
}

type ControlledChatStream = { requests: unknown[]; emit: (request: number, chunks: object[], finish?: boolean) => void };
export type StreamWindow = Window & { approvalStream: ControlledChatStream };

// Keep the response open between phases, so layout assertions cover waiting
// for approval and resuming the same answer, rather than just a final snapshot.
export async function controlledChatStream(page: Page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const requests: unknown[] = [];
    (window as unknown as StreamWindow).approvalStream = {
      requests,
      emit(index, chunks, finish = false) {
        for (const chunk of chunks) controllers[index].enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        if (finish) { controllers[index].enqueue(encoder.encode('data: [DONE]\n\n')); controllers[index].close(); }
      },
    };
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname !== '/api/chat') return originalFetch(input, init);
      const request = JSON.parse(String(init?.body));
      requests.push(request);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controllers.push(controller);
        const last = request.messages.at(-1);
        if (last?.role === "user" && request.trigger !== "regenerate-message") {
          (window as unknown as StreamWindow).approvalStream.emit(controllers.length - 1, [
            { type: "data-submission-saved", data: last.id, transient: true },
          ]);
        }
      } }), {
        headers: { 'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      });
    };
  });
}
