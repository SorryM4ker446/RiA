import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FullConfig } from "@playwright/test";
import { browserWorkspaceEnvironment } from "../helpers/e2e-run";
import { TEST_ACCESS_TOKEN } from "../helpers/workspace-entry";

/**
 * Prepare one standalone runtime when fixtures supply their own servers.
 * Both those servers and the shared service use the same test credential.
 */
export default function globalSetup(config: FullConfig) {
  const storageState = config.projects[0]?.use.storageState;
  if (typeof storageState !== "string") throw new Error("E2E storage state must be a run-specific file.");
  mkdirSync(dirname(storageState), { recursive: true });
  if (!config.webServer) {
    execFileSync(process.execPath, ["scripts/prepare-browser-runtime.mjs"], {
      env: { ...process.env, ...browserWorkspaceEnvironment(dirname(storageState)), LOCAL_ACCESS_TOKEN: TEST_ACCESS_TOKEN },
      stdio: "inherit", windowsHide: true,
    });
  }
  writeFileSync(storageState, `${JSON.stringify({
    cookies: [{
      name: "local_access",
      value: TEST_ACCESS_TOKEN,
      domain: "localhost",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    }],
    origins: [],
  }, null, 2)}\n`);
}
