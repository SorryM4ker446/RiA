import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { execFile } from "node:child_process";
import { validateProcessConfig, connectionCredentials } from "./connection-config";
import path from "node:path";
import { ApiError, failComponentLoad } from "@/lib/server/api-error";
import { EXTENSION_LIMITS, extensionToolsSchema, validateToolSchema, type ExtensionConfig, type ExtensionTool } from "./schema";

import { t, tf } from "@/lib/locale";
async function boundedResponse(response: Response, signal: AbortSignal): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader(); let size = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        signal.throwIfAborted();
        const item = await reader.read();
        if (item.done) { controller.close(); return; }
        size += item.value.byteLength;
        if (size > EXTENSION_LIMITS.responseBytes) { await reader.cancel(); throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("errors.extensionResponseExceeds512KiB") }); }
        controller.enqueue(item.value);
      } catch (error) { await reader.cancel().catch(() => {}); controller.error(error); }
    },
    async cancel(reason) { await reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function extensionFetch(endpoint: string, signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    const expected = new URL(endpoint);
    if (target.origin !== expected.origin || target.pathname !== expected.pathname) throw new ApiError({ code: "FORBIDDEN", message: t("errors.extensionsCanOnlyRequestTheirConfiguredEndpoint") });
    return boundedResponse(await fetch(input, { ...init, redirect: "error", signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) }), signal);
  };
}

async function withMcp<T>(config: Exclude<ExtensionConfig, { type: "http" }>, credentials: Record<string, string>, signal: AbortSignal,
  action: (client: Client) => Promise<T>, beforeConnect?: () => Promise<void>): Promise<T> {
  signal.throwIfAborted();
  // Ordinary chats and HTTP connections do not need the MCP client. Load it
  // before checking the executable so validation stays close to launch.
  const [{ Client }, { StdioClientTransport }, { StreamableHTTPClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]).catch(failComponentLoad);
  signal.throwIfAborted();
  await validateProcessConfig(config);
  signal.throwIfAborted();
  connectionCredentials(config, credentials);
  const transport = config.type === "mcp-http"
    ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: credentials, redirect: "error" }, fetch: extensionFetch(config.url, signal), reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } })
    : new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd, env: { ...credentials, ...(config.command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) }, stderr: "ignore", maxBufferSize: EXTENSION_LIMITS.responseBytes });
  const client = new Client({ name: "ria", version: "1" }, { capabilities: {}, jsonSchemaValidator: {
    getValidator<T>(schema: object) {
      const validate = validateToolSchema(schema);
      return (input: unknown) => validate(input) ? { valid: true as const, data: input as T, errorMessage: undefined } : { valid: false as const, data: undefined, errorMessage: "Extension output does not match its schema" };
    },
  } });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    // Windows child programs may own subprocesses. Stop the owned tree before
    // releasing its process identity, then let the SDK settle pending requests.
    if (transport instanceof StdioClientTransport && transport.pid && process.platform === "win32") {
      await new Promise<void>(resolve => execFile(path.join(process.env.SystemRoot ?? "C:/Windows", "System32/taskkill.exe"), ["/PID", String(transport.pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => resolve()));
    }
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  })();
  const abort = () => { void close(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await beforeConnect?.();
    signal.throwIfAborted();
    await client.connect(transport, { signal, timeout: EXTENSION_LIMITS.timeoutMs });
    signal.throwIfAborted();
    return await action(client);
  } finally { signal.removeEventListener("abort", abort); await close(); }
}

async function discover(client: Client, signal: AbortSignal): Promise<ExtensionTool[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools: ExtensionTool[] = []; const cursors = new Set<string>(); let cursor: string | undefined;
  do {
    const result = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: EXTENSION_LIMITS.timeoutMs });
    tools.push(...extensionToolsSchema.parse(result.tools.map(tool => ({ name: tool.name, description: tool.description ?? tool.name, inputSchema: tool.inputSchema, enabled: false }))));
    if (tools.length > EXTENSION_LIMITS.tools) throw new ApiError({ code: "VALIDATION_ERROR", message: tf("errors.tooManyExtensionTools", { max: EXTENSION_LIMITS.tools }) });
    cursor = result.nextCursor;
    if (cursor && cursors.has(cursor)) throw new ApiError({ code: "UPSTREAM_FAILED", message: t("errors.extensionReturnedARepeatedToolsPage") });
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return extensionToolsSchema.parse(tools);
}

export async function probeConnection(config: ExtensionConfig, credentials: Record<string, string>, signal: AbortSignal): Promise<ExtensionTool[]> {
  connectionCredentials(config, credentials);
  if (config.type !== "http") return withMcp(config, credentials, signal, client => discover(client, signal));
  // HEAD checks reachability and credentials without sending the configured business operation.
  const response = await extensionFetch(config.url, signal)(config.url, { method: "HEAD", headers: credentials });
  await response.body?.cancel();
  if (!response.ok && response.status !== 405) throw new ApiError({ code: "UPSTREAM_FAILED", message: tf("server.extension.checkHttp", { status: response.status }) });
  return [{ name: "request", description: config.description, inputSchema: config.inputSchema, enabled: false, alwaysLoad: false }];
}

function sameDefinition(a: ExtensionTool, b: ExtensionTool) {
  return canonical({ name: a.name, description: a.description, inputSchema: a.inputSchema }) === canonical({ name: b.name, description: b.description, inputSchema: b.inputSchema });
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
export { sameDefinition };

export async function callConnection(config: ExtensionConfig, credentials: Record<string, string>, tool: ExtensionTool,
  args: Record<string, unknown>, signal: AbortSignal, beforeSubmit?: () => Promise<void>): Promise<unknown> {
  connectionCredentials(config, credentials);
  if (config.type !== "http") return withMcp(config, credentials, signal, async client => {
    const current = (await discover(client, signal)).find(item => item.name === tool.name);
    if (!current || !sameDefinition(current, tool)) throw new ApiError({ code: "CONFLICT", message: t("errors.extensionToolDefinitionsChangedTestAndConfirmTools") });
    // Connecting and discovering tools can outlast the original decision.
    await beforeSubmit?.();
    signal.throwIfAborted();
    const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal, timeout: EXTENSION_LIMITS.timeoutMs });
    if (result.isError) throw new ApiError({ code: "UPSTREAM_FAILED", message: t("errors.extensionToolExecutionFailedCheckTheService") });
    return result;
  }, beforeSubmit);
  const url = new URL(config.url);
  if (config.method === "GET") for (const [key, value] of Object.entries(args)) url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
  await beforeSubmit?.();
  signal.throwIfAborted();
  const response = await extensionFetch(config.url, signal)(url, { method: config.method, headers: { ...credentials, "Content-Type": "application/json" }, ...(config.method === "GET" ? {} : { body: JSON.stringify(args) }) });
  if (!response.ok) { await response.body?.cancel(); throw new ApiError({ code: "UPSTREAM_FAILED", message: tf("server.extension.http", { status: response.status }) }); }
  const text = await response.text();
  if (!text) return null;
  if (response.headers.get("content-type")?.includes("json")) {
    try { return JSON.parse(text); } catch { throw new ApiError({ code: "UPSTREAM_FAILED", message: t("errors.extensionReturnedInvalidJSON") }); }
  }
  return text;
}

export function publicExtensionError(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return new ApiError({ code: signal.reason?.name === "TimeoutError" ? "TIMEOUT" : "CONFLICT", message: signal.reason?.name === "TimeoutError" ? t("server.extension.timeout") : t("server.extension.cancelled") });
  if (error instanceof ApiError) return error;
  return new ApiError({ code: "UPSTREAM_FAILED", message: t("errors.invalidExtensionConnectionOrResponseCheckURLProgram") });
}
