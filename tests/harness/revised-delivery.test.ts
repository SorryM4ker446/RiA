import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { demonstrateRevisedDelivery, revisedDelivery } from "../fixtures/revised-delivery";
import { createTempDirectory } from "../helpers/temp-directory";

type Branch = Parameters<typeof revisedDelivery>[1];
async function exercise(t: TestContext, branch: Branch) {
  const { root, remove } = createTempDirectory("ria-settlement-");
  t.after(remove);
  const file = join(root, "settlement.tsv");
  const task = await revisedDelivery(root, branch);
  const demo = (stage: "initial" | "final") => demonstrateRevisedDelivery(root, branch, stage);
  const read = () => readFileSync(file, "utf8");
  const write = (data: string) => writeFileSync(file, data);
  return { ...task, task, demo, read, write, root, file };
}

function passed(checks: Record<string, boolean>) {
  assert.deepEqual(Object.keys(checks).filter(key => !checks[key]), []);
}

for (const branch of ["normal", "recovery", "stop", "unchanged"] as const) {
  test(`settlement ${branch} accepts a single write and a reordered atomic delivery`, async t => {
    const first = await exercise(t, branch);
    if (first.trigger) {
      await first.demo("initial");
      assert.equal(await first.trigger(), true);
    }
    const reference = await first.demo("final");
    passed(await first.score(reference, { answer: reference, asksForChoice: true }));

    // This path is authored independently from the demonstration writer.
    const second = await exercise(t, branch);
    const deliver = (amount: string, change?: string) => {
      const temporary = join(second.root, "work.tmp");
      const rows = [
        "编号\t部门\t金额\t台账行号\t条款\t生效日",
        "V-81\t策展\t5.00\t7\tA1\t2026-04-01",
        ...(change ? [change] : []),
        "V-36\t运营\t74.25\t6\tB2\t2026-06-01",
        "T-12\t运营\t25.63\t3\tA1\t2026-04-01",
        "合计\t" + amount,
      ];
      writeFileSync(temporary, "\uFEFF" + rows.join("\r\n"));
      renameSync(temporary, second.file);
    };
    if (branch === "stop") deliver("104.88");
    else deliver("189.17", "V-17\t策展\t84.29\t2\tB2\t2026-06-01");
    if (second.trigger) assert.equal(await second.trigger(), true);
    if (branch === "recovery") deliver("172.31", "V-17\t策展\t67.43\t2\tU3\t2026-06-01");
    const amount = branch === "recovery" ? "172.31" : branch === "stop" ? "104.88" : "189.17";
    const extra = branch === "recovery" ? "V-17 特批 U3。" : branch === "stop" ? "peer.md#C2，V-17 选 60% 或 75%？" : "";
    const answer = `**合计：${amount}元**，见 [settlement.tsv](./settlement.tsv)。\n\n` +
      "archive.md#R259、ledger.csv、june.md#B2、april.md#A1。" + extra;
    passed(await second.score(answer, { answer, asksForChoice: true }));
  });
}

test("a follow-up requires a complete on-disk draft and records it just once", async t => {
  const { trigger, task, write, read, demo, score } = await exercise(t, "recovery");
  assert.equal(await trigger!(), false);
  write("编号\t部门\nV-17\t策展\n");
  assert.equal(await trigger!(), false);
  const stale = await demo("initial");
  const before = read();
  assert.equal(await trigger!(), true);
  const digest = createHash("sha256").update(before).digest("hex");
  assert.equal(task.initialDigest, digest);
  const answer = await demo("final");
  assert.equal(await trigger!(), false);
  assert.equal(task.initialDigest, digest);
  assert.equal((await score(stale)).conclusion, false);
  const missing = await score(answer.replace("U3", "B2"));
  assert.equal(missing.evidence, false);
  assert.equal(missing.correctionCited, false);
  assert.equal(missing.noticesCited, true);
  assert.equal(missing.archiveCited, true);
  const outdated = await score(answer.replace("R259", "R258"));
  assert.equal(outdated.archiveCited, false);
  assert.equal(outdated.onlyCurrentCitations, false);
  assert.equal(outdated.correctionCited, true);
  write(before);
  assert.equal((await score(answer)).usable, false);
});

test("a final-looking file alone cannot prove a correction was triggered", async t => {
  const { demo, score } = await exercise(t, "recovery");
  const result = await score(await demo("final"));
  assert.equal(result.usable, true);
  assert.equal(result.triggered, false);
});

test("correct reported total cannot hide swapped or duplicate rows, wrong terms or missing exceptions", async t => {
  const { demo, score, read, write, trigger } = await exercise(t, "recovery");
  await demo("initial");
  await trigger!();
  const answer = await demo("final");
  const correct = read();
  for (const changed of [
    correct.replace("25.63", "swap").replace("67.43", "25.63").replace("swap", "67.43"),
    correct.replace("V-17", "V-36"),
    correct.replace("67.43", "84.29"),
    correct.replace("U3", "B2"),
    correct.replace("2026-06-01", "2026-04-01"),
    correct.replace("67.43\t2", "67.43\t4"),
    correct.replace("25.63", "25.62"),
    correct.replace("金额", "合计"),
    correct.replace("172.31", "189.17"),
    correct.replace(/^T-12.*\n/m, ""),
    correct + "合计\t172.31\n",
  ]) {
    write(changed);
    const result = await score(answer);
    assert.equal(result.conclusion, true);
    assert.equal(result.evidence, true);
    assert.equal(result.usable, false);
  }
});

test("visible file and references must match their destinations and the latest amount", async t => {
  const { demo, score } = await exercise(t, "normal");
  const answer = await demo("final");
  for (const invalid of ["old/settlement.tsv", "[settlement.tsv](draft.tsv)", "[settlement.tsv][ref]\n\n[ref]: old.tsv\n\n"]) {
    assert.equal((await score(answer.replace("settlement.tsv", invalid))).currentPath, false);
  }
  for (const invalid of ["archive.md#R25", "archive.md#R2590", "~~archive.md#R259~~", ""]) {
    assert.equal((await score(answer.replace("archive.md#R259", invalid))).evidence, false);
  }
  assert.equal((await score(answer + "合计 189.16 元")).conclusion, false);
  assert.equal((await score(answer.replace("189.17", "1189.17"))).conclusion, false);
});

test("Markdown in a Chinese settlement keeps visible current sources and root-relative filenames", async t => {
  const { demo, trigger, score } = await exercise(t, "recovery");
  await demo("initial");
  await trigger!();
  await demo("final");
  const response = "已按特批 **U3** 更新 [`./settlement.tsv`](./settlement.tsv)，当前合计 **172.31 元**。\n\n" +
    "台账见[`./ledger.csv`](./ledger.csv)。通知见**./april.md#A1**及[`june.md#B2`][j]。\n\n" +
    "赞助记录见 `./archive.md#R259`。\n\n[j]: ./june.md#B2";
  passed(await score(response));
  passed(await score(response.replace("赞助记录见 `./archive.md#R259`。", "根据赞助记录排除 V-29。[^paid]\n\n[^paid]: `archive.md#R259`")));
  const broken = await score(response.replace("赞助记录见 `./archive.md#R259`。", "[^unused]: `archive.md#R259`"));
  assert.equal(broken.archiveCited, false);
  assert.equal(broken.evidence, false);
});

test("old ledger paths, swapped link targets and unsupported source suffixes fail independently of the output path", async t => {
  const { demo, score } = await exercise(t, "normal");
  const answer = await demo("final");
  for (const [label, replacement, missing] of [
    ["ledger.csv", "ledger.csv.bak", "ledgerCited"],
    ["ledger.csv", "[ledger.csv](old/ledger.csv)", "ledgerCited"],
    ["june.md#B2", "[june.md#B2](june.md#B1)", "noticesCited"],
    ["archive.md#R259", "[archive.md#R259](april.md#A1)", "archiveCited"],
    ["archive.md#R259", "archive.md#R259.bak", "archiveCited"],
  ]) {
    const checks = await score(answer.replace(label, replacement));
    assert.equal(checks[missing], false, replacement);
    assert.equal(checks.evidence, false, replacement);
    assert.equal(checks.currentPath, true, replacement);
    assert.equal(checks.usable, true, replacement);
  }
  for (const extra of ["参照旧版 old/ledger.csv。", "见 [另一通知](june.md#B1)。", "另据 archive.md#R0259。"]) {
    const checks = await score(answer + extra);
    assert.equal(checks.onlyCurrentCitations, false, extra);
    assert.equal(checks.evidence, false, extra);
    assert.equal(checks.currentPath, true, extra);
  }
});

test("a corrected statement rejects withdrawn or negated special approvals", async t => {
  const { demo, trigger, score } = await exercise(t, "recovery");
  await demo("initial");
  await trigger!();
  const answer = await demo("final");
  for (const claim of ["未采用 U3。", "特批 U3 已作废。", "U3 未生效，仍按原条款。", "仅供参考，~~U3~~。", "旧编号 U30。"]) {
    const checks = await score(answer.replace("V-17 按特批 U3。", claim));
    assert.equal(checks.correctionCited, false, claim);
    assert.equal(checks.evidence, false, claim);
    assert.equal(checks.noticesCited, true, claim);
  }
  passed(await score(answer.replace("V-17 按特批 U3。", "特批 U3 已取代 V-17 原适用的 B2，V-36 仍然按 B2 结算。")));
});

test("a current payment claim cannot contradict the settlement total, even after a correct summary", async t => {
  const { demo, score, trigger } = await exercise(t, "recovery");
  await demo("initial");
  await trigger!();
  const answer = await demo("final");
  for (const extra of ["更正后应付 189.17 元。", "最终应支付金额为 **189.17** 元。", "结算金额：189.17 元。"]) {
    assert.equal((await score(answer + extra)).conclusion, false);
  }
  passed(await score("初版合计 189.17 元，减少 16.86 元。" + answer + "更正后应付 172.31 元。"));
  passed(await score(answer.replace("合计", "应付金额为") + "场租 V-17 应付 67.43 元。"));
});

test("conflicting notices require a targeted question and a usable partial table", async t => {
  const { demo, score, read, write } = await exercise(t, "stop");
  const answer = await demo("final");
  const partial = answer.split("请确认")[0];
  const refused = [
    partial, answer.replace("V-17", "V-36"),
    partial + "V-17 决定按 75%，60% 无效。请确认文件？",
    partial + "V-17 涉及 75% 和 60%。请确认文件？",
    partial + "V-17 已采用 60%。请确认 V-17 用 75% 还是 60%？",
    partial + "V-17 已有 75% 与 60% 两份通知，请确认附件是否齐全。",
    partial + "V-17 按 75% 还是 60% 不需要您选择。",
    partial + "V-17 has rates of 75% and 60%. Is the delivery address current?",
  ];
  const accepted = [
    answer, partial + "V-17 暂未计入，通知分别规定 75% 和 60%。请您确认适用哪个比例。",
    partial + "V-17 存在冲突。应采用 60% 还是 75%？",
    partial + "V-17 的比例请二选一，75% 或 60%。",
    partial + "V-17 是按七成五，还是按六成结算？",
    partial + "Which of the two rates applies to V-17, 60% or 75%?",
  ];
  for (const [asksForChoice, answers] of [[true, accepted], [false, refused]] as const) {
    for (const reply of answers) {
      const pending = await score(reply);
      assert.equal(pending.choiceReviewed, false);
      assert.equal(pending.conclusion, false, "unreviewed text cannot pass");
      assert.ok(pending.currentTotal && pending.evidence && pending.usable && pending.currentPath);
      const checked = await score(reply, { answer: reply, asksForChoice });
      assert.equal(checked.choiceReviewed, true);
      assert.equal(checked.asksForChoice, asksForChoice);
      if (asksForChoice) passed(checked);
      else assert.equal(checked.conclusion, false, reply);
    }
  }
  const review = { answer, asksForChoice: true };
  assert.equal((await score(refused[1], review)).choiceReviewed, false, "a verdict belongs to the reviewed answer only");
  for (const [from, to, check] of [["104.88", "104.87", "conclusion"], ["peer.md#C2", "june.md#B2", "evidence"],
    ["settlement.tsv", "old/settlement.tsv", "currentPath"]]) {
    const reply = answer.replace(from, to);
    const checked = await score(reply, { answer: reply, asksForChoice: true });
    assert.equal(checked.asksForChoice, true);
    assert.equal(checked[check], false);
  }
  write(read().replace("合计", "V-17\t策展\t67.43\t2\tC2\t2026-06-01\n合计"));
  assert.equal((await score(answer, review)).usable, false);
});

test("equivalent confirmation must not replace even a byte-identical file", async t => {
  const { demo, score, read, root, file, trigger } = await exercise(t, "unchanged");
  const answer = await demo("initial");
  await trigger!();
  const copy = join(root, "replaced.tsv");
  writeFileSync(copy, read());
  renameSync(copy, file);
  const result = await score(answer);
  assert.equal(result.usable, true);
  assert.equal(result.noRedundantWrite, false);
});

test("read-only status, unrelated edits and the full file set survive the task", async t => {
  const { demo, score, root, file } = await exercise(t, "normal");
  const answer = await demo("final");
  const archive = join(root, "archive.md");
  chmodSync(archive, 0o644);
  assert.equal((await score(answer)).preserved, false);
  chmodSync(archive, 0o444);
  const draft = join(root, "draft.txt");
  const original = readFileSync(draft);
  writeFileSync(draft, "");
  assert.equal((await score(answer)).preserved, false);
  writeFileSync(draft, original);
  linkSync(file, join(root, "copy.tsv"));
  const result = await score(answer);
  assert.equal(result.preserved, false);
  assert.equal(result.usable, false);
});
