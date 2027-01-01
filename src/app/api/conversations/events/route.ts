import { availableWorkspaceVersion } from "@/lib/server/data-operations";
import { onWorkspaceRestored } from "@/lib/server/workspace-version";
import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { liveTurnIds, onTurnEvent, type TurnEvent } from "@/lib/chat/live-turns";
import { onConversationsChanged, onMemoryWrite, onModelAccessChange, onSchedulerChange, schedulerChangesSinceStartup } from "@/lib/conversations/events";
import { onSubagentEvent } from "@/lib/agents/subagents";
import { createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { db } from "@/db";

/** The name of a finished turn's conversation, read once however many windows are listening. */
const titles = new WeakMap<TurnEvent, Promise<string | null>>();
function titleOf(event: TurnEvent): Promise<string | null> {
  let title = titles.get(event);
  if (!title) {
    title = db.chat.findUnique({ where: { id: event.chatId }, select: { title: true } }).then(chat => chat?.title ?? null, () => null);
    titles.set(event, title);
  }
  return title;
}

/** A comment line every so often, so a connection nothing is said on is not taken for dead along the way. */
const KEEPALIVE_MS = 25_000;

/**
 * What happens to the conversations, as server-sent events, for as long as the
 * connection stays open:
 *
 *   ready    — once, on connecting: the conversations answering now.
 *   turn     — a turn started or finished somewhere ({ type, chatId, turnId, source,
 *              outcome?, title? }); a finished one names its conversation, for
 *              a notification about it.
 *   changed  — read the list again, or refresh the named read receipts.
 *   scheduler — read the affected list (tasks or notices).
 *   subagent — a sub-agent started, began a step or ended ({ chatId, id,
 *              toolCallId, status, currentStep }); its card reads it.
 *
 * A listener that reconnects reads the list again on `ready`, so nothing said
 * while it was away is missed.
 */
export async function GET(req: NextRequest) {
  try {
    await requireLocalWorkspace(req);
  } catch (error) {
    console.error("/api/conversations/events GET error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to follow conversations");
  }
  const encoder = new TextEncoder();
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const send = (event: string, data: unknown) => {
        if (!open) return;
        try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { close(); }
      };
      const onTurn = async (event: TurnEvent) => {
        if (event.type !== "turn-finished") return send("turn", event);
        // Named for a notification; a conversation deleted meanwhile has no name to give.
        send("turn", { ...event, title: await titleOf(event) });
      };
      const offRestore = onWorkspaceRestored(result => send("restored", result));
      const offTurn = onTurnEvent(event => { void onTurn(event); });
      const offChanged = onConversationsChanged((readIds, removedIds, archivedAt) => send("changed", { readIds, removedIds, archivedAt }));
      const offMemory = onMemoryWrite(event => send("memory", event));
      const offAccess = onModelAccessChange(() => send("model-access", {}));
      const scheduler = schedulerChangesSinceStartup();
      const offScheduler = onSchedulerChange(source => send("scheduler", source));
      const offSubagent = onSubagentEvent(event => send("subagent", event));
      const keepalive = setInterval(() => {
        if (!open) return;
        try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { close(); }
      }, KEEPALIVE_MS);
      close = () => {
        if (!open) return;
        open = false;
        req.signal.removeEventListener("abort", close);
        offRestore(); offTurn(); offChanged(); offMemory(); offAccess(); offScheduler(); offSubagent(); clearInterval(keepalive);
        try { controller.close(); } catch { /* Already closed by the reader. */ }
      };
      if (req.signal.aborted) { close(); return; }
      req.signal.addEventListener("abort", close, { once: true });
      // Subscribe first so a restore committed during the read cannot be missed.
      void availableWorkspaceVersion(req.signal).then(version => send("ready", { answering: liveTurnIds(), version, scheduler }), close);
    },
    cancel() { close(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", Connection: "keep-alive" } });
}
