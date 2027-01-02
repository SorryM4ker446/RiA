import { checkWorkspaceVersion, workspaceVersion } from "./workspace-version";
import { AsyncLocalStorage } from "node:async_hooks";
import { outsideUsageStage } from "@/lib/models/call-context";
import { randomUUID } from "node:crypto";
import { t } from "@/lib/locale";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { assertRequestSecurity } from "@/lib/server/request-security";
import type { NextRequest } from "next/server";

type Job = "title" | "terminal" | "subagent" | "reports" | "index" | "folders" | "ocr" | "checkpoints" | "scheduler";
type Context = { requestId: string; workspaceId?: string };
const state = globalThis as typeof globalThis & { dataOperations?: { updateRequired: boolean; active: number; jobs: Map<Job, number>; exclusive: Set<() => void> | null; context: AsyncLocalStorage<Context> } };
const operations = state.dataOperations ??= { updateRequired: false, active: 0, jobs: new Map<Job, number>(), exclusive: null, context: new AsyncLocalStorage<Context>() };

/** This service cannot reopen after a required update. Existing leases still
 * count toward the installer's exclusive handoff, including streaming replies. */
export function pauseForRequiredUpdate() {
  operations.updateRequired = true;
}

function assertAcceptingWork() {
  if (operations.updateRequired) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.desktop.requiredUpdate") });
}

export const dataRequestContext = () => operations.context.getStore();
export function identifyDataOperation(workspaceId: string) { const context = dataRequestContext(); if (context) context.workspaceId = workspaceId; }
export function retainDataOperation(kind?: Job) {
  assertAcceptingWork();
  if (operations.exclusive) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("lib.server.backupRestoreBusy") });
  operations.active++;
  if (kind) operations.jobs.set(kind, (operations.jobs.get(kind) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    operations.active--;
    if (kind) {
      const count = operations.jobs.get(kind)! - 1;
      if (count) operations.jobs.set(kind, count);
      else operations.jobs.delete(kind);
    }
  };
}

export async function runBackgroundDataOperation<T>(operation: () => Promise<T>, options?: { chargeToTurn?: boolean; kind?: Job }): Promise<T> {
  const release = retainDataOperation(options?.kind);
  try {
    // Independent maintenance (memory, indexing, post-answer compaction) has
    // its own lifetime. Only work requested for this answer keeps its owner.
    return await operations.context.run({ requestId: randomUUID() }, () =>
      options?.chargeToTurn ? operation() : outsideUsageStage(operation));
  } finally {
    release();
  }
}

// The local service has one database and one media store. Never restore while a
// request can still persist an answer, execute a tool, or migrate old media.
export function protectDataOperation<Args extends [NextRequest, ...unknown[]]>(handler: (...args: Args) => Promise<Response>) {
  return async (...args: Args): Promise<Response> => {
    try {
      assertRequestSecurity(args[0]);
      const release = retainDataOperation();
      try {
        return await operations.context.run({ requestId: randomUUID() }, async () => {
          const response = await handler(...args);
          if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) { release(); return response; }
          const reader = response.body.getReader();
          return new Response(new ReadableStream({
            async pull(controller) {
              try { const item = await reader.read(); if (item.done) { release(); controller.close(); } else controller.enqueue(item.value); }
              catch (error) { release(); controller.error(error); }
            },
            async cancel(reason) { try { await reader.cancel(reason); } finally { release(); } },
          }), { status: response.status, headers: response.headers });
        });
      } catch (error) { release(); throw error; }
    } catch (error) { return createApiErrorResponse(error, t("lib.server.dataOperationFailed")); }
  };
}

// Backup endpoints authenticate before reading their body. An earlier
// restore may have committed by the time the body arrives.
export async function exclusiveWorkspaceRequest<T>(request: NextRequest, operation: () => Promise<T>) {
  assertAcceptingWork();
  return exclusiveDataOperation(async () => {
    await checkWorkspaceVersion(request);
    request.signal.throwIfAborted();
    return operation();
  });
}

// A document or event stream opened during replacement must not announce
// the new version while its first API requests would still be refused.
export async function availableWorkspaceVersion(signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    const pending = operations.exclusive;
    if (!pending) {
      const version = await workspaceVersion();
      if (!operations.exclusive) return version;
      continue;
    }
    await new Promise<void>(resolve => {
      const resume = () => {
        signal?.removeEventListener("abort", resume);
        pending.delete(resume);
        resolve();
      };
      pending.add(resume);
      signal?.addEventListener("abort", resume, { once: true });
    });
  }
}

// Maintenance that starts from a fresh database query can be coalesced
// across an exclusive operation. Never enqueue a captured write or old job.
export function deferMaintenance(rescan: () => void) {
  if (operations.updateRequired) return true;
  if (!operations.exclusive) return false;
  operations.exclusive.add(rescan);
  return true;
}

export async function exclusiveDataOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (operations.exclusive || operations.active) {
    const jobs = [...operations.jobs.keys()].map(kind => t(`lib.server.busy.${kind}`)).join(", ");
    throw new ApiError({ code: "CONFLICT", message: [t("lib.server.operationsBusy"), jobs].filter(Boolean).join(" ") });
  }
  const pending = operations.exclusive = new Set<() => void>();
  try { return await operation(); }
  finally {
    operations.exclusive = null;
    for (const rescan of pending) {
      try { rescan(); } catch { console.error("maintenance.resume.failed"); }
    }
  }
}
