import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

// Report cumulative times from the same launch the smoke deadline covers.
// Keep request URLs, paths and arbitrary subprocess output out of the summary.
export function desktopSmokeReport(log, launchedAt) {
  const timings = [];
  let completed = false;
  const stages = [
    ["Local Next.js service is ready", "health check passed"],
    ["Next stdout GET /chat 200 ", "chat response"],
    ["Desktop smoke: chat input ready", "chat input verified"],
    ["Restarting local Next.js service", "restart requested"],
    ["Desktop smoke: restart navigation complete", "restart navigation complete"],
    ["Desktop smoke: document export verified", "document export verified"],
    ["Desktop smoke: restored workspace verified", "restored workspace verified"],
  ];
  for (const line of log.split(/\r?\n/)) {
    const match = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\] \[INFO\] (.*)$/.exec(line);
    if (!match) continue;
    const elapsed = Date.parse(match[1]) - launchedAt;
    if (!Number.isFinite(elapsed)) continue;
    // Only the main process writes this entire record. Next's output may
    // quote the same words. Shutdown and the parent's checks still follow.
    const finished = match[2] === "Desktop Electron smoke test passed";
    if (finished) completed = true;
    const message = stripVTControlCharacters(match[2]).replace(/\s+/g, " ");
    const stage = finished ? "in-app checks complete" : stages.find(([prefix]) => message.startsWith(prefix))?.[1];
    if (stage && elapsed >= 0) timings.push(`Electron +${elapsed} ms: ${stage}`);
  }
  return { completed, timings };
}

// Only the application's redacted log is printed. Settings, databases and
// Chromium profile files are not diagnostic output and must stay private.
export function printDesktopSmokeDiagnostics(root, write = console.error) {
  const logFile = join(root, "data", "logs", "desktop.log");
  let descriptor;
  try {
    descriptor = openSync(logFile, "r");
    const size = fstatSync(descriptor).size;
    const buffer = Buffer.alloc(Math.min(size, 32 * 1024));
    const bytes = readSync(descriptor, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    write(`Desktop application log (last ${bytes} bytes):\n${buffer.subarray(0, bytes).toString("utf8")}`);
  } catch (error) {
    write(`Desktop application log unavailable (${error.code ?? "read error"}): ${logFile}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
