// Instrument both Electron and its storage worker with the same clock units.
// The first two words are the simulated stall flag and the number of commits.
const { DatabaseSync } = require("node:sqlite");
const { getEnvironmentData } = require("node:worker_threads");
const counters = getEnvironmentData("composer-commits");
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sql !== "COMMIT") return exec.call(this, sql);
  const start = performance.now();
  if (Atomics.load(counters, 0)) Atomics.wait(counters, 0, 1, 20);
  const result = exec.call(this, sql);
  Atomics.store(counters, 2 + Atomics.add(counters, 1, 1), Math.round((performance.now() - start) * 1000));
  return result;
};
