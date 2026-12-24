import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { POST } from "@/app/api/desktop/handoff/route";
import { proxy } from "@/proxy";
import { exclusiveDataOperation, retainDataOperation } from "@/lib/server/data-operations";
import { terminalEnvironment } from "@/lib/terminal/runtime";
import { localAccessCookie } from "../helpers/local-access";

const host = "127.0.0.1:40001";
const session = randomUUID();
const handoff = randomUUID();
const request = (headers: Record<string, string> = {}, signal?: AbortSignal) => new NextRequest(`http://${host}/api/desktop/handoff`, {
  method: "POST", signal, headers: { host, origin: `http://${host}`, cookie: `desktop_session=${session}`, "X-RiA-Desktop-Handoff": handoff, ...headers },
});

beforeEach(() => {
  process.env.APP_RUNTIME = "desktop";
  process.env.DESKTOP_SERVER_HOST = host;
  process.env.DESKTOP_SESSION_TOKEN = session;
  process.env.DESKTOP_HANDOFF_TOKEN = handoff;
});

test("a desktop session alone cannot reserve the workspace for handoff", async () => {
  assert.equal(proxy(request()).status, 200);
  const invalid: Record<string, string>[] = [{ cookie: "" }, { origin: "https://example.com" }, { "X-RiA-Desktop-Handoff": "" }, { "X-RiA-Desktop-Handoff": randomUUID() }];
  for (const headers of invalid) {
    assert.equal((await POST(request(headers))).status, 403);
  }
  assert.equal(terminalEnvironment().DESKTOP_HANDOFF_TOKEN, undefined);
  assert.equal(getDefaultEnvironment().DESKTOP_HANDOFF_TOKEN, undefined);
  delete process.env.DESKTOP_HANDOFF_TOKEN;
  assert.equal((await POST(request({ "X-RiA-Desktop-Handoff": "" }))).status, 403);
  process.env.APP_RUNTIME = "test";
  process.env.DESKTOP_HANDOFF_TOKEN = handoff;
  assert.equal((await POST(request({ cookie: localAccessCookie() }))).status, 403);
  await exclusiveDataOperation(async () => {});
});

test("handoff rejects active work and holds exclusive access until its response is cancelled", async () => {
  const finish = retainDataOperation("scheduler");
  try { assert.equal((await POST(request())).status, 409); }
  finally { finish(); }
  const response = await POST(request());
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  try {
    assert.deepEqual((await reader.read()).value, Uint8Array.of(0x31));
    assert.throws(() => retainDataOperation("scheduler"), { code: "SERVICE_UNAVAILABLE" });
    assert.equal((await POST(request())).status, 409);
  } finally { await reader.cancel(); }
  await exclusiveDataOperation(async () => {});
});

test("disconnecting the desktop closes the response and releases exclusive access", async () => {
  const controller = new AbortController();
  const response = await POST(request({}, controller.signal));
  const reader = response.body!.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(0x31));
  controller.abort();
  assert.ok((await reader.read()).done);
  await exclusiveDataOperation(async () => {});
});
