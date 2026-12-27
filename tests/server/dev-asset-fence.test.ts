import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants.js";
import nextConfig from "../../next.config.ts";

test("only desktop development defers dynamic compilation and standalone builds keep document workers", t => {
  const previous = process.env.APP_RUNTIME;
  t.after(() => {
    if (previous === undefined) delete process.env.APP_RUNTIME;
    else process.env.APP_RUNTIME = previous;
  });
  process.env.APP_RUNTIME = "desktop";
  const desktop = nextConfig(PHASE_DEVELOPMENT_SERVER);
  assert.equal(desktop.experimental?.turbopackLazyDynamicImports, true);
  assert.equal(desktop.experimental?.turbopackLazyDynamicImportsSSR, true);
  assert.equal(desktop.experimental?.turbopackFileSystemCacheForDev, false);
  assert.equal(desktop.outputFileTracingIncludes?.["/api/documents"], undefined);

  const build = nextConfig(PHASE_PRODUCTION_BUILD);
  const files = build.outputFileTracingIncludes?.["/api/documents"] ?? [];
  for (const name of ["pdfjs-dist", "mammoth", "tesseract.js-core"]) {
    assert.ok(files.some(path => path.includes(`/${name}/`)), name);
  }
  process.env.APP_RUNTIME = "web";
  for (const config of [build, nextConfig(PHASE_DEVELOPMENT_SERVER)]) {
    assert.equal(config.experimental?.turbopackLazyDynamicImports, undefined);
    assert.equal(config.experimental?.turbopackLazyDynamicImportsSSR, undefined);
    assert.equal(config.experimental?.turbopackFileSystemCacheForDev, undefined);
  }
});

/**
 * The printed entry and the dev asset fence must agree on the loopback host
 * spellings. A mismatch is invisible in unit tests: the page renders and the
 * API answers while every stylesheet and bundle is rejected as cross-origin.
 */
test("development launcher entry, asset allowlist and Next config stay aligned", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const launcherSource = await readFile("scripts/run-with-local-db.mjs", "utf8");
  assert.match(launcherSource, /entryOrigin = .*`http:\/\/localhost:\$\{port\}`/, "the printed entry must use localhost, the host the dev server initializes");

  const config = nextConfig(PHASE_DEVELOPMENT_SERVER);
  assert.deepEqual([...config.allowedDevOrigins ?? []].sort(), ["127.0.0.1", "[::1]"]);

  // The fence allows the init hostname plus this list; a loopback IP missing
  // here reproduces the unstyled-page defect through the real server below.
  t.mock.method(globalThis, "fetch", async () => new Response("Unauthorized", { status: 403 }));
  const { blockCrossSiteDEV } = await import("next/dist/server/lib/router-utils/block-cross-site-dev.js");
  const assetRequest = {
    url: "/_next/static/chunks/main-app.js",
    headers: { "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site", referer: "http://127.0.0.1:3000/chat" },
  };
  // The fence only reads url and headers; a full socket is not part of what is under test.
  const request = assetRequest as unknown as IncomingMessage;
  const response = { statusCode: 200, end() {} } as unknown as ServerResponse;
  assert.equal(blockCrossSiteDEV(request, response, config.allowedDevOrigins, "localhost"), false, "a browser script load from 127.0.0.1 must pass the dev fence");
});
