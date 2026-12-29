import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { closeMeteredDelivery } from "../helpers/delivery-model";
import { realBudget, requestBudget } from "../helpers/real-budget";
import { createTempDirectory } from "../helpers/temp-directory";

function setup(t: TestContext, dispatched = true) {
  const { root, remove } = createTempDirectory("ria-delivery-billing-");
  t.after(remove);
  const log = join(root, "requests.jsonl");
  const budget = realBudget(root, 1);
  budget.begin();
  if (dispatched) requestBudget(log, 1)("request", 0.5, {})({ status: 200, costUsd: 0.25, response: {} });
  const events: string[] = [];
  const session = {
    async quit() { events.push("quit"); },
    server: {
      root,
      async stop() {
        events.push("stop");
        // The committed rows are only available after the server exits.
        const db = new DatabaseSync(join(root, "app.db"));
        try {
          db.exec("CREATE TABLE model_requests (id TEXT, costUsd REAL, inputTokens INTEGER, outputTokens INTEGER)");
          if (dispatched) db.exec("INSERT INTO model_requests VALUES ('request', 0.25, 1, 1)");
        } finally { db.close(); }
      },
      async close() { events.push("close"); },
    },
  };
  type Billing = Parameters<typeof closeMeteredDelivery>[1];
  const published: Parameters<Billing["publish"]>[0][] = [];
  const billing: Billing = {
    log, budget, opening: 1, initialUsage: 1,
    async readUsage() { events.push("usage"); return 1.25; },
    async publish(record) { events.push("publish"); published.push(record); },
  };
  return { session, billing, events, published, reopen: () => realBudget(root, 1) };
}

test("a desktop exit failure publishes the committed bill and stops future spending before surfacing the error", async t => {
  const { session, billing, events, published, reopen } = setup(t);
  const failure = new Error("Unexpected desktop exit");
  session.quit = async () => { events.push("quit"); throw failure; };
  await assert.rejects(closeMeteredDelivery(session, billing), error => error === failure);
  assert.deepEqual(events, ["quit", "stop", "usage", "publish", "close"]);
  assert.deepEqual(published, [{
    requests: 1, costUsd: 0.25, unknownCostRequests: 0, billed: 0.25,
    total: 0.25, balancePending: false, stopped: "desktop-shutdown-failed",
  }]);
  const next = reopen();
  assert.deepEqual([next.usd, next.opening, next.stopped], [0.25, 1, "desktop-shutdown-failed"]);
});

test("normal desktop settlement returns the published bill and skips a second balance check with no dispatch", async t => {
  for (const dispatched of [true, false]) {
    const { session, billing, events, published, reopen } = setup(t, dispatched);
    const record = await closeMeteredDelivery(session, billing);
    assert.deepEqual(events, ["quit", "stop", ...(dispatched ? ["usage"] : []), "publish", "close"]);
    assert.deepEqual(published, [record]);
    assert.equal(record.stopped, undefined);
    assert.equal(reopen().usd, dispatched ? 0.25 : 0);
  }
});

test("a failed service stop cannot publish a partial bill or clear the unsettled budget", async t => {
  const { session, billing, events, reopen } = setup(t);
  session.server.stop = async () => { events.push("stop"); throw new Error("Service still running"); };
  await assert.rejects(closeMeteredDelivery(session, billing), /Service still running/);
  assert.deepEqual(events, ["quit", "stop", "close"]);
  assert.throws(reopen, /did not settle/);
});

test("a failed receipt attachment cannot prevent cleanup or conceal a simultaneous desktop exit failure", async t => {
  const { session, billing, events, reopen } = setup(t);
  const exit = new Error("Desktop exit"), publish = new Error("Attachment failure");
  session.quit = async () => { throw exit; };
  billing.readUsage = async () => { throw new Error("Balance unavailable"); };
  billing.publish = async () => { throw publish; };
  await assert.rejects(closeMeteredDelivery(session, billing), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [exit, publish]);
    return true;
  });
  assert.deepEqual(events, ["stop", "close"]);
  assert.equal(reopen().stopped, "balance-unavailable");
  assert.equal(reopen().usd, 0.25);
});
