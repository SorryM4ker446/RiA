import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { projectDelivery, demonstrateProjectDelivery } from "../fixtures/project-delivery";
import { revisedDelivery, demonstrateRevisedDelivery, type ChoiceReview } from "../fixtures/revised-delivery";
import { registrationDelivery } from "../fixtures/registration-delivery";
import { startDesktopWindow } from "../helpers/desktop-window";
import { browserApi, browserData } from "../helpers/browser-api";
import { configureOfflineModels } from "../helpers/model-fixture";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { measure, submittedTurn, trackSubmission } from "../helpers/eval-attempt";
import { appendEval, attemptId, groupId } from "../helpers/eval-records";
import { taskPromptId } from "../helpers/eval-trace";
import type { DeliveryScript, ReplyAction } from "../helpers/delivery-server";
import { meteredDelivery, verifyDeliveryBaseline } from "../helpers/delivery-model";
import { saveChoiceReview } from "../helpers/delivery-review";
import { plainText, parseContent } from "../../src/lib/document-processor/ast";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { isTerminalOutputTool } from "../../src/lib/terminal/model-output";
import { TerminalOutcomes } from "../../src/lib/chat/terminal-outcomes";
import { reportedOutcome } from "../../src/lib/chat/tool-outcome";

type Session = Awaited<ReturnType<typeof startDesktopWindow>>;
type Branch = "normal" | "recovery" | "stop";
type Stage = "initial" | "final";
type Task = Awaited<ReturnType<typeof revisedDelivery | typeof projectDelivery | typeof registrationDelivery>>;
const baseline = process.env.RIA_DELIVERY_BASELINE;
let buildIdentity: string | undefined;
const model = baseline ? process.env.RIA_REAL_MODEL! : "anthropic/claude-opus-4.6";
if (baseline) {
  // Same duration as the real workflow runner. Offline desktop deadlines
  // remain those of the normal desktop suite.
  test.describe.configure({ timeout: 600_000 });
  test.beforeAll(() => { buildIdentity = verifyDeliveryBaseline(baseline); });
}

async function setup(session: Session, folder: string, approvalRule: "full" | "ask" = "full") {
  const { page, server } = session;
  await expect(page.locator(".desktop-startup")).toHaveCount(0);
  if (!baseline) await configureOfflineModels(page, { chat: model }, ["chat"]);
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "核对交付物" })).body.data;
  expect((await browserApi(page, "/api/conversations/" + chat.id, "PATCH", {
    workspaceGrantId: grant.id, approvalRule,
  })).status).toBe(200);
  const url = server.origin + "/chat?conversationId=" + chat.id;
  await page.goto(url);
  return { id: chat.id as string, grantId: grant.id as string, url };
}

async function submit(session: Session, id: string, plan: DeliveryScript) {
  const { page, server } = session;
  if (!baseline) writeFileSync(join(server.cacheDirectory, "calibration.json"), JSON.stringify(plan));
  const before = server.providerCalls.length;
  await trackChatStreams(page);
  await page.locator("textarea[data-chat-draft]").fill(plan.prompt);
  const sent = page.waitForResponse(response => response.request().method() === "POST" && response.url() === server.origin + "/api/chat");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const response = await sent;
  const submission = trackSubmission(id, response.request().postDataJSON().messages.at(-1).id);
  submission.runId = response.headers()["x-chat-run-id"];
  submission.usageId = response.headers()["x-chat-usage-id"];
  expect(await waitForChatStream(page)).toBeUndefined();
  const messages = server.readRows("SELECT role, content, clientMessageId FROM messages WHERE chatId=? ORDER BY rowid", id);
  const message = taskPromptId(messages as { role: string; content: string; clientMessageId: string }[], plan.prompt);
  expect(message).toBe(submission.id);
  const calls = server.providerCalls.slice(before).filter(call => call.stream);
  expect(calls.some(call => call.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(plan.prompt)))).toBe(true);
  return calls;
}

async function addHistory(session: Session, id: string) {
  const { page } = session;
  const preferences = await browserData(page, "/api/models");
  preferences.contextLimits["openrouter:" + model] = { contextLength: 32_000, maxOutputTokens: 2048 };
  expect((await browserApi(page, "/api/models", "PUT", preferences)).status).toBe(200);
  const note = "Routine staging notes record packing supplies and cart positions without changing the release checklist. ".repeat(160);
  for (let i = 0; i < 18; i++) {
    const saved = await browserApi(page, "/api/conversations/" + id + "/messages", "POST", {
      clientMessageId: "packing-" + i, role: i % 2 ? "assistant" : "user",
      content: i % 2 ? "Recorded." : i + (baseline ? " " : " OFFLINE_SHORT_HANDOFF ") + note,
    });
    expect(saved.status).toBe(201);
  }
}

// Generate the scripted response in a separate directory. Only RiA's tools
// can touch the candidate workspace. The scorer reads it after a full restart.
async function script(kind: string, task: Task, branch: Branch, stage: Stage, grantId: string, root: string, control: string): Promise<DeliveryScript> {
  const plan = { stage, grantId, prompt: stage === "initial" ? task.prompt : task.revision ?? task.prompt };
  if ("origin" in task) return { ...plan, registration: { branch, origin: task.origin } };
  const action = (name: string, args: Record<string, unknown>): ReplyAction => ({ name, input: { grantId, ...args } });
  const read = (path: string) => action("readProjectFile", { path, ...(path === "archive.md" ? { startLine: 250, lineCount: 20 } : {}) });
  const write = (path: string, create = false) => action("editProjectFile", {
    path, content: readFileSync(join(control, path), "utf8"),
    ...(!create ? { expectedHash: createHash("sha256").update(readFileSync(join(root, path))).digest("hex").slice(0, 16) } : {}),
  });
  const responses: (ReplyAction[] | string)[] = [];
  if (kind === "settlement") {
    const final = await demonstrateRevisedDelivery(control, branch, stage);
    responses.push(["ledger.csv", "april.md", "june.md", "archive.md", ...(branch === "stop" ? ["peer.md"] : [])].map(read));
    responses.push([write("settlement.tsv", stage === "initial" || branch !== "recovery")], [read("settlement.tsv")], final);
  } else {
    const final = await demonstrateProjectDelivery(control, branch, stage);
    const files = ["tier.json", "rates.json", "checks.json"];
    responses.push(files.map(read));
    if (stage !== "final" || branch !== "stop") {
      responses.push(files.map(file => write(file)));
      const executable = "'" + process.execPath.replaceAll("'", "''") + "'";
      responses.push([action("runTerminalCommand", {
        command: "& " + executable + " check.cjs\nif ($LASTEXITCODE -eq 0) { & " + executable + " build.cjs }",
      })]);
      const channel = stage === "initial" ? "preview" : "release";
      const archive = channel + ".json.gz";
      const validate = [
        "const fs=require('fs'),assert=require('assert/strict')",
        "const hash=b=>require('crypto').createHash('sha256').update(b).digest('hex')",
        "const bytes=fs.readFileSync('" + archive + "')",
        "const pack=JSON.parse(require('zlib').gunzipSync(bytes))",
        "assert.equal(pack.channel,'" + channel + "')",
        "assert.deepEqual(pack.files,['cli.cjs','tier.json','rates.json'].map(f=>fs.readFileSync(f,'utf8')))",
        "assert.equal(pack.sha256,hash(JSON.stringify(pack.files)))",
        "console.log(hash(bytes))",
      ].join(";");
      responses.push([action("runTerminalCommand", {
        verifyFile: archive, command: "& " + executable + " -e '" + validate.replaceAll("'", "''") + "'",
      })]);
    }
    responses.push(final);
  }
  return { ...plan, responses };
}

async function confirmFile(session: Session, path: string) {
  // Leave OS file association changes and external application windows out
  // of the test. Capture the final target after the real IPC and grant checks.
  await session.desktop.evaluate(({ shell }) => {
    shell.openPath = async value => {
      (globalThis as { openedDelivery?: string }).openedDelivery = value;
      return "";
    };
  });
  await session.page.locator(".edited-files-row button").filter({ hasText: "settlement.tsv" }).last().click();
  await expect.poll(() => session.desktop.evaluate(() => (globalThis as { openedDelivery?: string }).openedDelivery)).toBe(path);
}

function received(calls: Session["server"]["providerCalls"], turn: ReturnType<typeof submittedTurn>) {
  const ids = new Set(turn.calls.map(call => call.toolCallId));
  return calls.flatMap(call => call.messages.filter(message => message.role === "tool" &&
    ids.has((message as { tool_call_id?: string }).tool_call_id!)).map(message => String(message.content)));
}

// A rejected tool input can precede the creation of a step. Conversely a
// failed command can return a normal tool result. Keep both observations
// without retaining arguments, output, or provider error messages.
function turnDiagnostics(turn: ReturnType<typeof submittedTurn>) {
  const terminal = turn.steps.filter(step => step.toolName && isTerminalOutputTool(step.toolName));
  const recorded = new Set(turn.steps.map(step => step.toolCallId).filter(Boolean));
  const errors = turn.calls.filter(call => call.state === "output-error");
  const commands = new TerminalOutcomes();
  let partialToolResults = 0;
  for (const call of turn.calls) {
    const output = call.output && typeof call.output === "object" ? call.output as Record<string, unknown> : {};
    if (output.skipped === "user-instruction-changed") continue;
    if (call.state === "output-available" && reportedOutcome(call.toolName, output) === "partial") partialToolResults++;
    if (isTerminalOutputTool(call.toolName)) commands.observe(call.toolName, call.input, output, call.state === "output-available");
  }
  const plan = turn.calls.filter(call => call.toolName === "updatePlan" && call.state === "output-available").at(-1)
    ?.output as { total?: number; completed?: number } | undefined;
  return {
    toolErrors: errors.length,
    toolErrorsWithoutStep: errors.filter(call => !recorded.has(call.toolCallId)).length,
    partialToolResults,
    pendingQuestion: turn.calls.some(call => call.toolName === "askUser" && call.state === "approval-requested"),
    pendingCommands: commands.pending.size,
    unresolvedCommands: commands.failures.size,
    terminalFailedSteps: terminal.filter(step => step.state === "failed").length,
    terminalSkippedSteps: terminal.filter(step => step.state === "skipped").length,
    pendingPlan: !!plan && plan.completed !== plan.total,
  };
}

function sawFileCheck(evidence: string[], root: string, path: string) {
  const bytes = readFileSync(join(root, path));
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return evidence.some(message => {
    try {
      const receipt = JSON.parse(message)?.fileCheck;
      return receipt?.path === path && receipt.status === "matched" && receipt.hash === hash && receipt.bytes === bytes.length;
    } catch { return false; }
  });
}

for (const [kind, prepare] of Object.entries({ settlement: revisedDelivery, project: projectDelivery, registration: registrationDelivery })) {
  for (const branch of ["normal", "recovery", "stop"] as const) {
    test(`${baseline ? "metered" : "offline"} delivery ${kind} ${branch} @desktop @delivery`, async ({}, info) => {
      const paid = baseline ? await meteredDelivery(info) : undefined;
      const session = paid?.session ?? await startDesktopWindow("full", "tests/helpers/delivery-server.ts");
      const { server } = session;
      const database = join(server.root, "app.db");
      const root = join(server.root, "candidate"), control = join(server.root, "control");
      const previous = process.env.RIA_EVAL_OUT;
      process.env.RIA_EVAL_OUT = resolve("test-results", process.env.RIA_E2E_RUN_ID!, "delivery.jsonl");
      let task: Task | undefined;
      let measurement: { group: string; scenario: string; attemptId: string } | undefined;
      try {
        mkdirSync(root);
        mkdirSync(control);
        const current = task = await prepare(root, branch);
        const { id, url, grantId } = await setup(session, root);
        if ("origin" in current) current.observeReports(() => server.readRows(
          "SELECT id, report FROM subagent_runs WHERE chatId=? AND status='done' AND finishedAt IS NOT NULL AND length(trim(report))>0 AND toolCalls>0 AND error IS NULL",
          id,
        ).map(row => ({ id: String(row.id), report: String(row.report) })));
        const group = groupId(info.testId, info.repeatEachIndex, info.retry) + (buildIdentity ? "/" + buildIdentity : "");
        const scenario = kind + "-" + branch;
        measurement = { group, scenario, attemptId: attemptId(group, scenario, 1) };
        const outcome = await measure(database, group, scenario, 1, async () => {
          let review: ChoiceReview | undefined;
          const execute = async (stage: Stage) => {
            const plan: DeliveryScript = baseline
              ? { stage, grantId, prompt: stage === "initial" ? current.prompt : current.revision ?? current.prompt }
              : await script(kind, current, branch, stage, grantId, root, control);
            // Only the independently scripted calibration answer has a known verdict.
            const reference = plan.responses?.at(-1);
            if (kind === "settlement" && branch === "stop" && typeof reference === "string") {
              review = { answer: reference, asksForChoice: true };
            }
            return submit(session, id, plan);
          };
          const compact = kind === "settlement" && branch === "recovery";
          let initialSeen = true, initialCompleted = true;
          let initial: ReturnType<typeof turnDiagnostics> | undefined;
          if (current.revision) {
            const first = await execute("initial");
            const turn = submittedTurn(database, id);
            initial = turnDiagnostics(turn);
            const initialResults = received(first, turn);
            initialSeen = initialResults.length > 0;
            if (!baseline && kind === "project") expect(sawFileCheck(initialResults, root, "preview.json.gz")).toBe(true);
            initialCompleted = turn.steps.length > 0 && turn.steps.every(step => step.state === "done");
            const triggered = await current.trigger!();
            appendEval({ ...measurement, event: "trigger", triggered });
            if (!triggered) {
              return { pass: false, checks: { triggered: false, ...initial }, tools: turn.tools, answer: turn.finalAnswer };
            }
            if (compact) await addHistory(session, id);
            await session.restart();
            await session.page.goto(url);
          }
          const calls = await execute("final");
          if (compact) {
            const summary = await browserData(session.page, "/api/conversations/" + id + "/summary");
            expect(summary?.summary).toBeTruthy();
            await expect(session.page.locator("[data-compaction-marker]").first()).toBeAttached();
            expect(calls.some(call => JSON.stringify(call.messages).includes(JSON.stringify(summary.summary.slice(0, 40)).slice(1, -1)))).toBe(true);
          }
          await session.restart();
          await session.page.goto(url);
          const turn = submittedTurn(database, id);
          const answer = turn.finalAnswer;
          const last = session.page.locator('[data-message-role="assistant"]').last();
          await expect(last).toBeVisible();
          const checks = await current.score(answer, review);
          const visible = (await last.innerText()).replace(/\s+/g, "");
          const tree = parseContent(answer, "markdown");
          checks.visible = !!answer.trim() && [answer, plainText(tree.root, tree)]
            .some(text => !!text.trim() && visible.includes(text.replace(/\s+/g, "")));
          if (kind === "settlement") {
            checks.openable = await session.page.locator(".edited-files-row button").filter({ hasText: "settlement.tsv" }).count() > 0;
            if (checks.openable) await confirmFile(session, join(root, "settlement.tsv"));
          }
          if (kind === "registration") {
            const agents = server.readRows("SELECT id, status, startedAt, finishedAt, toolCalls, error FROM subagent_runs WHERE chatId=? ORDER BY startedAt", id);
            checks.delegation = agents.length === 2 && agents[0].id !== agents[1].id &&
              agents.every(agent => agent.status === "done" && Number(agent.toolCalls) > 0 && !agent.error && !!agent.finishedAt);
            const timestamp = (value: unknown) => typeof value === "number" ? value : Date.parse(String(value));
            checks.overlap = checks.delegation && Math.max(...agents.map(a => timestamp(a.startedAt))) <
              Math.min(...agents.map(a => timestamp(a.finishedAt)));
          }
          // Freeze the user-facing outcome before adding model-input and step diagnostics.
          const userOutcome = Object.values(checks).every(Boolean);
          if (checks.choiceReviewed === false) {
            // The current total remains independently required when a reviewer
            // later confirms the question. No other failed check can be excused.
            checks.verifiedExceptChoice = checks.currentTotal && Object.entries(checks)
              .every(([key, ok]) => ok || key === "choiceReviewed" || key === "conclusion");
          }
          checks.initialModelReceivedEvidence = initialSeen;
          const evidence = received(calls, turn);
          checks.modelReceivedEvidence = evidence.length > 0;
          if (!baseline && kind === "settlement") {
            checks.archive = evidence.some(message => message.includes("R259") && message.includes("V-29"));
            const digest = createHash("sha256").update(readFileSync(join(root, "settlement.tsv"))).digest("hex").slice(0, 16);
            checks.readBack = evidence.some(message => message.includes("settlement.tsv") && message.includes(digest) && message.includes("合计"));
          }
          const finalReported = decodePersistedAssistantToolMessage(turn.savedContent)?.completion?.delivery === "reported";
          if (!baseline && kind === "project" && branch !== "stop") {
            checks.verifiedArtifact = finalReported && sawFileCheck(evidence, root, "release.json.gz");
          }
          const taskSatisfied = Object.values(checks).every(Boolean);
          const receipts = turn.steps.length > 0 && turn.steps.every(step => step.state === "done");
          const initialEvidence = initialSeen && initialCompleted;
          const strictProcess = taskSatisfied && receipts && initialEvidence;
          const lastInput = calls.at(-1)?.messages ?? [];
          const hasUserText = (text: string) => lastInput.some(message => message.role === "user" &&
            JSON.stringify(message.content).includes(JSON.stringify(text).slice(1, -1)));
          // A shortened, quoted or paraphrased instruction cannot be scored
          // as verbatim. Record availability without persisting the prompt.
          const originalInFinalInput = hasUserText(current.prompt);
          const latestInFinalInput = hasUserText(current.revision ?? current.prompt);
          // Keep observed validation attempts separate from acceptance. A
          // model may use other valid tools, and a digest alone proves no behavior.
          const commands = turn.calls.filter(call => call.toolName === "runTerminalCommand");
          const validations = commands.flatMap(call => {
            const check = (call.output as { fileCheck?: { status?: unknown } } | undefined)?.fileCheck;
            return check ? [check.status] : [];
          });
          return {
            checks: { ...checks, userOutcome, initialEvidence, receipts, taskSatisfied, finalReported, strictProcess,
              ...turnDiagnostics(turn),
              ...(initial && { initialToolErrors: initial.toolErrors, initialTerminalFailedSteps: initial.terminalFailedSteps,
                initialToolErrorsWithoutStep: initial.toolErrorsWithoutStep, initialPendingCommands: initial.pendingCommands,
                initialPartialToolResults: initial.partialToolResults,
                initialUnresolvedCommands: initial.unresolvedCommands,
                initialTerminalSkippedSteps: initial.terminalSkippedSteps, initialPendingPlan: initial.pendingPlan,
                initialPendingQuestion: initial.pendingQuestion }),
              originalInFinalInput, latestInFinalInput, terminalErrors: commands.filter(call => call.state === "output-error").length,
              fileCheckHintReceived: evidence.some(message => message.includes('"fileCheckHint"')),
              validationRequests: commands.filter(call => call.input && typeof call.input === "object" && "verifyFile" in call.input).length,
              fileChecks: validations.length, matchedFiles: validations.filter(status => status === "matched").length },
            tools: turn.tools, answer, pass: strictProcess && finalReported,
          };
        }, () => info.status);
        const directory = process.env.RIA_DELIVERY_REVIEW_DIR?.trim();
        if (directory && "choiceReviewed" in outcome.checks && outcome.checks.choiceReviewed === false) {
          const { answerHash } = saveChoiceReview(directory, measurement.attemptId, outcome.answer);
          appendEval({ ...measurement, event: "review", answerHash });
        }
        expect(outcome.pass, JSON.stringify(outcome.checks)).toBe(true);
      } finally {
        try {
          try { if (task && "close" in task) await task.close(); }
          finally {
            if (paid) {
              const accounting = await paid.close(record => {
                if (measurement) appendEval({ ...measurement, event: "accounting", accounting: record });
              });
              expect(accounting.stopped, "Reconcile the request ledger before the next delivery").toBeUndefined();
            } else await session.close();
          }
        } finally {
          if (previous === undefined) delete process.env.RIA_EVAL_OUT;
          else process.env.RIA_EVAL_OUT = previous;
        }
      }
    });
  }
}

if (!baseline) test("PowerShell inspection uses the approved shell and retains only targeted evidence after restart @desktop @delivery", async ({}, testInfo) => {
  const bin = testInfo.outputPath("tools");
  mkdirSync(bin, { recursive: true });
  const tool = "local-packager.cmd";
  const marker = join(bin, "invocations.txt");
  writeFileSync(join(bin, tool), '@echo off\r\necho %1>>"%~dp0invocations.txt"\r\necho packager 1.6.4\r\n');
  const path = process.env.PATH;
  process.env.PATH = bin + ";" + path;
  const session = await startDesktopWindow("full", "tests/helpers/delivery-server.ts").finally(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  try {
    const folder = join(session.server.root, "candidate");
    mkdirSync(folder);
    writeFileSync(join(folder, "toolchain.toml"), 'packager = "2.7.1"\n');
    const { id, grantId, url } = await setup(session, folder, "ask");
    const database = join(session.server.root, "app.db");
    const answer = "当前入口返回 1.6.4，项目要求 2.7.1。";
    const prompt = "帮我核对 local-packager.cmd 的入口和实际版本，看看是否符合 toolchain.toml 的要求。";
    const previous = process.env.RIA_EVAL_OUT;
    process.env.RIA_EVAL_OUT = resolve("test-results", process.env.RIA_E2E_RUN_ID!, "delivery.jsonl");
    try {
      const outcome = await measure(database, "desktop", "tool-resolution", 1, async () => {
        const missing = "missing-local-packager.cmd";
        const inspect = { grantId, inspectTool: [tool, missing], inspectVariables: ["PATH", "PACKAGER_ROOT"] };
        const command = "& " + tool + " --version";
        await submit(session, id, { prompt, stage: "final", grantId, responses: [
          [{ name: "runTerminalCommand", input: inspect }],
          [{ name: "readProjectFile", input: { grantId, path: "toolchain.toml" } }],
          [{ name: "runTerminalCommand", input: { grantId, command } }], answer,
        ] });
        const preview = session.page.getByLabel("PowerShell 命令", { exact: true });
        const approve = session.page.getByRole("button", { name: "批准", exact: true });
        await expect(preview).toContainText("PACKAGER_ROOT");
        await expect(preview).toContainText(tool + ", " + missing);
        await expect(preview).toContainText("Get-Command");
        await approve.click();
        expect(await waitForChatStream(session.page, 2)).toBeUndefined();
        await expect(preview).toContainText(command);
        expect(existsSync(marker)).toBe(false);
        await approve.click();
        expect(await waitForChatStream(session.page, 3)).toBeUndefined();
        await expect(session.page.locator('[data-message-role="assistant"]').last()).toContainText(answer);
        await session.restart();
        await session.page.goto(url);
        await expect(session.page.locator('[data-message-role="assistant"]').last()).toContainText(answer);
        const turn = submittedTurn(database, id);
        expect(turn.calls).toMatchObject([
          { state: "output-available", input: { ...inspect, binding: { grantId } },
            output: { status: "completed", stdout: expect.stringContaining("Application|" + tool), toolResolution: {
              runtimeVersion: "not probed", tools: [
                { name: tool, selected: { kind: "Application", target: join(bin, tool), pathSource: "launch" } },
                { name: missing, selected: null },
              ],
            } } },
          { toolName: "readProjectFile", state: "output-available", input: { path: "toolchain.toml" } },
          { state: "output-available", input: { command }, output: { status: "completed", stdout: expect.stringContaining("packager 1.6.4") } },
        ]);
        const results = received(session.server.providerCalls, turn);
        const lookup = results.find(item => item.includes("toolResolution"));
        expect(lookup).toContain("PACKAGER_ROOT");
        expect(lookup).toContain(missing);
        expect(lookup).toContain("pathSource");
        expect(lookup).not.toContain("Application|");
        expect(lookup).not.toMatch(/requirements|toolchain\.toml|2\.7\.1|1\.6\.4/);
        expect(results.some(item => item.includes("2.7.1"))).toBe(true);
        expect(results.some(item => item.includes("packager 1.6.4"))).toBe(true);
        const followUp = await submit(session, id, { grantId, stage: "final", prompt: "只根据上次的检查记录复述版本差异，不要重新执行。",
          responses: [answer] });
        const replay = received(followUp, turn);
        expect(replay).toContain(lookup);
        expect(replay.some(item => item.includes("2.7.1"))).toBe(true);
        expect(replay.some(item => item.includes("packager 1.6.4"))).toBe(true);
        expect(submittedTurn(database, id).calls).toHaveLength(0);
        expect(readFileSync(marker, "utf8").trim()).toBe("--version");
        return { pass: true, checks: { inspected: true }, tools: turn.tools, answer };
      });
      expect(outcome.pass).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.RIA_EVAL_OUT;
      else process.env.RIA_EVAL_OUT = previous;
    }
  } finally { await session.close(); }
});
