export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { recoverModelAttempts } = await import("@/lib/models/call-controls");
    await recoverModelAttempts();
    // No command survives a restart; expired or orphaned terminal logs can go.
    const { pruneTerminalLogs } = await import("@/lib/terminal/logs");
    await pruneTerminalLogs().catch(() => console.error("terminal.log.prune.failed"));
    // Undo checkpoints past their retention or the store's size go; so does content nothing needs.
    const { pruneCheckpoints } = await import("@/lib/checkpoints/prune");
    const pruning = pruneCheckpoints().catch(() => console.error("checkpoints.prune.failed"));
    // Isolated services can receive an exclusive backup as their first request.
    // Finish startup maintenance before advertising readiness to the test harness.
    if (process.env.APP_RUNTIME === "test") await pruning;
    const { startBackupMaintenance } = await import("@/lib/backups/maintenance");
    startBackupMaintenance();
    // Started here rather than from a route: a schedule the user switched on has
    // to fire whether or not anything is open. The poller is inert while every
    // job is off or nothing is due.
    //
    // Only the desktop shell runs one. `next dev` and the test suites run this
    // same file, and a poller there takes real backups and makes billed model
    // calls against a workspace nobody asked it to touch — with no way to stop
    // it short of pausing every schedule in the settings card.
    if (process.env.APP_RUNTIME === "desktop") {
      const { startScheduler } = await import("@/lib/scheduler/runner");
      startScheduler().start();
      // Defer loading each worker's dependencies along with its work so the
      // initial health check does not wait for idle document services.
      setTimeout(() => {
        void import("@/lib/documents/semantic").then(module => module.warmDocumentSearch())
          .catch(() => console.error("documents.index.warm.failed"));
      }, 5_000).unref();
      // Scanned pages a restart left unread carry on, after the window and the first page.
      setTimeout(() => {
        void import("@/lib/documents/ocr/runner").then(module => module.resumeDocumentOcr())
          .catch(() => console.error("documents.ocr.resume.failed"));
      }, 8_000).unref();
      // Synced folders are watched from now on, and each is scanned once for what changed while RiA was closed.
      setTimeout(() => {
        void import("@/lib/documents/folders/sync").then(module => module.startKnowledgeFolderWatching())
          .catch(() => console.error("documents.folders.start.failed"));
      }, 10_000).unref();
    }
  }
}
