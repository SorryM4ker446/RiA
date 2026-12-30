import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelMessage, UIMessage } from "ai";
import { createHash } from "node:crypto";
import { assertContextFits, contextBudget, estimateContextTokens, estimateImageTokens, imageDimensions, estimateTextTokens, requestOutputCap, MIN_CALIBRATION } from "@/lib/models/context-budget";
import { createStepContext, modelHistoryRecords, withoutToolRecords } from "@/lib/chat/step-context";
import { stepImageStats } from "@/lib/chat/step-images";
import { contextReportSchema, latestContextReport } from "@/lib/chat/context-report";
import { projectReasoning } from "@/lib/models/reasoning-replay";
import { buildChatContext } from "@/lib/chat/context";
import { summaryCapacity } from "@/lib/chat/task-summary";
import { preferencesSchema, defaultModelPreferences } from "@/lib/models/preferences-schema";

const user: ModelMessage = { role: "user", content: "Fix the bug. Preserve the public API and verify the result." };
function block(id: string, size = 3500): ModelMessage[] { return [
  { role: "assistant", content: [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: id, input: { command: `node test-${id}.cjs` } }] },
  { role: "tool", content: [{ type: "tool-result", toolName: "runTerminalCommand", toolCallId: id, output: { type: "json", value: { status: "completed", exitCode: 2, stdout: `progress ${"0".repeat(22)}\n`.repeat(Math.ceil(size / 32)) + `error TS2304 ${id}\nTests: 2 failed`, fileChanges: { complete: true, files: [{ kind: "modified", path: "src/math.ts" }] } } } }] },
]; }

/** Excerpts only shorten results, so with the bulk in the call only a model fold can make room. */
function bulkyBlock(id: string): ModelMessage[] { return [
  { role: "assistant", content: [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: id, input: { command: `node test-${id}.cjs`, script: `progress ${"0".repeat(22)}\n`.repeat(Math.ceil(3500 / 32)) } }] },
  { role: "tool", content: [{ type: "tool-result", toolName: "runTerminalCommand", toolCallId: id, output: { type: "json", value: { status: "completed", exitCode: 2, stdout: `error TS2304 ${id}`, stderr: "" } } }] },
]; }

test("model capacity uses catalog limits, configurable reductions, and a labelled unknown planning ceiling", () => {
  const known = contextBudget({ contextLength: 128_000, maxOutputTokens: 4096 }, { contextLength: 64_000, maxOutputTokens: 8000 });
  assert.equal(known.contextWindow, 64_000); assert.equal(known.outputTokens, 4096); assert.equal(known.capacitySource, "configured");
  assert.equal(known.inputTokens + known.outputTokens + known.safetyTokens, known.contextWindow);
  assert.equal(contextBudget({ contextLength: 128_000 }, { contextLength: 256_000 }).contextWindow, 128_000);
  assert.equal(contextBudget().capacitySource, "unknown");
  assert.equal(contextBudget().contextWindow, 131_072);
  const legacy = defaultModelPreferences(); delete (legacy as Partial<typeof legacy>).contextLimits;
  assert.deepEqual(preferencesSchema.parse(legacy).contextLimits, {});
  assert.equal(preferencesSchema.safeParse({ ...legacy, contextLimits: { "openrouter:test/model": { contextLength: 0, maxOutputTokens: 1 } } }).success, false);
});

test("the sent output cap uses the known limit that the input leaves room for, and none when the limit is unknown", () => {
  const unknown = contextBudget({ contextLength: 1_000_000 });
  assert.equal(unknown.outputLimit, null);
  assert.equal(unknown.outputTokens, 8192, "the planning reservation is unchanged");
  // Unknown: no cap is sent, so the provider's own default applies rather than a guess above the model's real limit.
  assert.equal(requestOutputCap(unknown, undefined, 10_000), undefined);
  assert.equal(requestOutputCap(unknown, undefined, 900_000), undefined);
  assert.equal(requestOutputCap(contextBudget({ contextLength: 128_000 }), undefined, 10_000), undefined, "a typical 128K model with an 8K limit is not sent 110K");
  assert.equal(requestOutputCap(unknown, 512, 10_000), 512, "an explicit caller cap is kept");
  assert.equal(requestOutputCap(unknown, 200_000, 900_000), 1_000_000 - unknown.safetyTokens - 900_000, "and kept within the known window");
  assert.equal(requestOutputCap(contextBudget(), 50_000, 10_000), 50_000, "with an unknown window too, the caller's cap is sent as asked");

  const catalog = contextBudget({ contextLength: 200_000, maxOutputTokens: 128_000 });
  assert.equal(catalog.outputTokens, 8192); assert.equal(catalog.outputLimit, 128_000);
  assert.equal(requestOutputCap(catalog, undefined, 10_000), 128_000);
  const crowded = requestOutputCap(catalog, undefined, 150_000)!;
  assert.equal(crowded, 200_000 - catalog.safetyTokens - 150_000, "input and output stay within the window");
  assert.equal(requestOutputCap(catalog, undefined, catalog.inputTokens), catalog.outputTokens, "never below the reservation");
  assert.equal(requestOutputCap(catalog, 1024, 10_000), 1024);

  const configured = contextBudget({ contextLength: 200_000, maxOutputTokens: 128_000 }, { maxOutputTokens: 300_000 });
  assert.equal(configured.outputLimit, 128_000, "configuration cannot exceed the catalog limit");
  assert.equal(contextBudget({ contextLength: 200_000 }, { maxOutputTokens: 64_000 }).outputLimit, 64_000);
});

test("input accounting includes system prompts, tools, unicode, and attachments", () => {
  const budget = contextBudget({ contextLength: 4096 });
  assert.ok(estimateContextTokens("中文🙂") > estimateContextTokens("abc"));
  assert.throws(() => assertContextFits(budget, { system: "0".repeat(4000), messages: [user] }), { code: "CONTEXT_LIMIT" });
  assert.throws(() => assertContextFits(budget, { messages: [user], tools: [{ inputSchema: { description: "0".repeat(4000) } }] }), { code: "CONTEXT_LIMIT" });
  assert.throws(() => assertContextFits(budget, { attachment: new Uint8Array(16_000) }), { code: "CONTEXT_LIMIT" });
});

test("reasoning summaries cost the same when streamed as fragments or delivered in one block", () => {
  const summary = (text: string, index = 0) => ({ type: "reasoning.summary", format: "openai-responses-v1", index, summary: text });
  const fragments = Array.from({ length: 400 }, () => summary(" text"));
  const opaque = { type: "reasoning.encrypted", format: "openai-responses-v1", data: "0".repeat(512) };
  const signed = { type: "reasoning.text", format: "anthropic-claude-v1", text: " signed", signature: "0".repeat(512) };
  const message = (details: object[]) => ({ role: "assistant", content: [{ type: "reasoning", text: "summary",
    providerOptions: { openrouter: { reasoning_details: details } } }] });
  const raw = message([...fragments, opaque, summary(" another ", 1), signed, summary(" block", 1)]);
  const expected = message([summary(" text".repeat(400)), opaque, summary(" another ", 1), signed, summary(" block", 1)]);
  const before = JSON.stringify(raw);
  assert.equal(estimateContextTokens({ messages: [raw] }), estimateContextTokens({ messages: [expected] }));
  assert.equal(estimateContextTokens({ prompt: [raw] }), estimateContextTokens({ prompt: [expected] }));
  assert.equal(JSON.stringify(raw), before);
  assert.ok(estimateContextTokens([raw]) > estimateContextTokens([message([summary(" text".repeat(400))])]) + 1000,
    "opaque and signed state still consume budget");
});

test("context estimates count a provider replay snapshot once per response", () => {
  const opaque = { type: "reasoning.encrypted", format: "openai-responses-v1", data: "RANDOM9-".repeat(200) };
  const summary = { type: "reasoning.summary", format: "openai-responses-v1", index: 0, summary: "Observed a test failure." };
  const origin = { providerId: "openrouter", protocol: "openrouter-chat-completions-v1", responseId: "96aee9df-dca0-449e-9d42-17a4191d671d" };
  const reasoning = { type: "reasoning", text: "Observed a test failure." };
  const call = { type: "tool-call", toolCallId: "test-one", toolName: "readTerminalLog", input: {} };
  const complete = { openrouter: { reasoning_details: [opaque, summary] } };
  const partial = { openrouter: { reasoning_details: [summary] } };
  const local = { role: "assistant", content: [
    { ...reasoning, providerOptions: { ...complete, riaReasoning: origin } },
    { ...call, providerOptions: { ...partial, riaReasoning: origin } },
  ] };
  const forwarded = { ...local, providerOptions: complete };
  const expected = { role: "assistant", content: [reasoning, call], providerOptions: complete };
  assert.equal(estimateContextTokens([local]), estimateContextTokens([expected]));
  assert.equal(estimateContextTokens({ prompt: [forwarded] }), estimateContextTokens({ prompt: [expected] }));
  assert.deepEqual(local.content[0].providerOptions.openrouter.reasoning_details, [opaque, summary]);
});

test("the character-class estimate stays below byte counting for text yet never undercounts dense or random input", () => {
  const prose = "The build failed because the helper module was renamed during the refactor.";
  const code = "export function add(a: number, b: number) { return a + b; }";
  for (const text of [prose, code]) {
    assert.ok(estimateTextTokens(text) < Buffer.byteLength(text, "utf8") / 2);
    assert.ok(estimateTextTokens(text) >= text.split(/\s+/).length);
  }
  assert.equal(estimateTextTokens("0".repeat(1000)), 1000, "each digit and symbol is a token");
  assert.equal(estimateTextTokens("{}".repeat(500)), 1000);
  assert.equal(estimateTextTokens("中".repeat(100)), 150);
  assert.equal(estimateTextTokens("🙂".repeat(100)), 400);
  // Mixed-case random text tokenizes at roughly 0.7 tokens per character.
  const random = Array.from({ length: 200 }, (_, index) => createHash("sha256").update(String(index)).digest("base64")).join("");
  assert.ok(estimateTextTokens(random) >= random.length * 0.7);
  assert.equal(estimateContextTokens("abc", 2), 2 * estimateContextTokens("abc"));
  assert.equal(estimateContextTokens("abc", 0.5), Math.ceil(estimateContextTokens("abc") * 0.5), "provider usage can lower the estimate");
  assert.equal(estimateContextTokens("abc", 0.1), estimateContextTokens("abc", MIN_CALIBRATION), "but never below the documented overestimate");
  assert.equal(contextBudget().counting, "character-class-estimate");
});

test("summary capacity grows with the model window within fixed bounds", () => {
  const small = summaryCapacity(contextBudget({ contextLength: 12_000 }));
  assert.ok(small.outputTokens <= 2048); assert.ok(small.inputTokens <= contextBudget({ contextLength: 12_000 }).inputTokens);
  const medium = summaryCapacity(contextBudget({ contextLength: 128_000, maxOutputTokens: 16_384 }));
  assert.equal(medium.outputTokens, 8000);
  assert.ok(medium.inputTokens > 100_000, "evidence goes in one call when the model can hold it");
  const large = summaryCapacity(contextBudget({ contextLength: 1_000_000, maxOutputTokens: 32_000 }));
  assert.equal(large.outputTokens, 16_384); assert.ok(large.inputTokens > 900_000);
  assert.ok(large.stateTokens >= large.outputTokens * 4 && large.stateTokens <= large.inputTokens / 2);
  assert.equal(summaryCapacity(contextBudget({ contextLength: 1_000_000, maxOutputTokens: 1024 })).outputTokens, 1024, "never above the model's output limit");
});

test("the history window is measured in estimated tokens when a token budget is given", () => {
  const turn = (id: string, role: "user" | "assistant", text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
  const messages = [...Array.from({ length: 10 }, (_, index) => turn(`m${index}`, index % 2 ? "assistant" : "user", "plain english prose ".repeat(50))), turn("latest", "user", "continue")];
  const characters = buildChatContext(messages, { maxMessages: messages.length, maxCharacters: 3000 });
  const tokens = buildChatContext(messages, { maxMessages: messages.length, maxTokens: 3000 });
  assert.ok(tokens.messages.length > characters.messages.length, "the same number of tokens holds more prose than characters");
  assert.equal(tokens.omittedMessages, 0);
  const dense = buildChatContext(messages.map(message => message.id === "latest" ? message : turn(message.id, message.role as "user" | "assistant", "1234567890".repeat(100))), { maxMessages: messages.length, maxTokens: 3000 });
  assert.ok(dense.omittedMessages > 0, "dense content is still bounded");
  assert.equal(dense.messages.at(-1)!.id, "latest");
});

test("provider-reported input usage raises later step estimates for the stream and is never lowered", async () => {
  const messages = [user, ...bulkyBlock("one"), ...bulkyBlock("two")];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 40_000 }), system: "system", summarize: async () => "state" });
  await manager.prepare(messages);
  assert.equal(manager.report.compactions, 0);
  const first = manager.report.estimatedInputTokens;
  manager.observeUsage(undefined);
  manager.observeUsage(first / 2);
  assert.ok(manager.report.usageCalibration < 0.6, "what the provider counted replaces the guess the stream began with");
  const lowered = manager.report.usageCalibration;
  manager.observeUsage(first / 4);
  assert.equal(manager.report.usageCalibration, lowered, "from there it does not drop back within the stream");
  manager.observeUsage(first * 5);
  assert.ok(manager.report.usageCalibration > 4.9);
  await manager.prepare(messages);
  assert.ok(manager.report.compactions >= 1, "the calibrated estimate reaches the compaction trigger");
  assert.ok(manager.report.estimatedInputTokens <= manager.report.budget.inputTokens);
  manager.observeUsage(1);
  assert.ok(manager.report.usageCalibration > 4.9);
});

test("later steps of a stream are measured from the provider's reported input plus the appended messages", async () => {
  const messages = [user, ...block("one")];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", calibration: 0.5, summarize: async () => "state" });
  await manager.prepare(messages);
  assert.equal(manager.report.usageCalibration, 0.5, "a learned scale below one applies from the first step");
  manager.observeUsage(1234);
  const appended = block("two");
  await manager.prepare([...messages, ...appended]);
  const delta = estimateContextTokens([...messages, ...appended]) - estimateContextTokens(messages);
  assert.equal(manager.report.estimatedInputTokens, 1234 + Math.ceil(delta * manager.report.usageCalibration));
});

test("a measured prefix near the limit pays for request framing only once", async () => {
  const budget = contextBudget({ contextLength: 10_000 });
  const manager = createStepContext({ budget, system: "S", summarize: async () => "state" });
  const prefix: ModelMessage[] = [{ role: "user", content: "1".repeat(6400) }];
  const messages: ModelMessage[] = [...prefix, { role: "assistant", content: "2".repeat(120) }];
  await manager.prepare(prefix);
  manager.observeUsage(estimateContextTokens({ system: "S", messages: prefix }));
  await manager.prepare(messages);
  assert.equal(manager.report.estimatedInputTokens, estimateContextTokens({ system: "S", messages }));
});

test("a fold keeps recent complete exchanges once the older prefix frees enough room", async () => {
  for (const contextLength of [10_000, 32_000, 128_000, undefined]) {
    const budget = contextBudget({ contextLength });
    const history: ModelMessage[] = Array.from({ length: 10 }, (_, i): ModelMessage[] => [
      { role: "user", content: "request " + i },
      { role: "assistant", content: `evidence ${i} ` + "1".repeat(Math.floor(budget.inputTokens * 0.09)) },
    ]).flat();
    const messages: ModelMessage[] = [...history, { role: "user", content: "keep evidence 7" }];
    const folds: string[][] = [];
    const manager = createStepContext({ budget, system: "system", summarize: async records => { folds.push(records); return "summary"; } });
    const sent = await manager.prepare(messages);
    assert.equal(folds.length, 1);
    const fold = contextReportSchema.parse(manager.report).lastFold!;
    assert.equal(fold.beforeTokens, estimateContextTokens({ system: "system", messages }));
    assert.equal(fold.afterTokens, estimateContextTokens({ system: "system", messages: sent.messages }));
    assert.equal(folds[0].length, 2 * fold.coveredTurns);
    assert.ok(fold.coveredTurns > 0 && fold.coveredTurns <= 7);
    assert.deepEqual(sent.messages.slice(1), messages.slice(2 * fold.coveredTurns));
    assert.ok(estimateContextTokens({ system: "system", messages: messages.slice(2 * (fold.coveredTurns - 1)) }) > budget.targetTokens);
    assert.ok(fold.afterTokens <= budget.inputTokens);
    assert.deepEqual((await manager.prepare(messages)).messages, sent.messages);
    assert.equal(folds.length, 1);
  }
});

test("removing incompatible reasoning on fallback preserves the folded boundary and current request", async () => {
  const original = { providerId: "openrouter" as const, modelId: "model-one" };
  const raw: ModelMessage[] = [
    { role: "user", content: "Older" },
    { role: "assistant", content: [{ type: "reasoning", text: "Only for model one", providerOptions: {
      riaReasoning: { ...original, protocol: "openrouter-chat-completions-v1", responseId: "96aee9df-dca0-449e-9d42-17a4191d671d" },
      openrouter: { reasoning_details: [{ type: "reasoning.text", text: "Private replay" }] },
    } }] },
    { role: "assistant", content: "1".repeat(7500) }, user,
  ];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "S", summarize: async () => "Earlier" });
  const initial = await manager.prepare(projectReasoning(raw, original));
  assert.equal(initial.messages.at(-1), user);
  assert.equal(manager.report.compactions, 1);
  for (const ref of [{ ...original, modelId: "model-two" }, { providerId: "deepseek" as const, modelId: "deepseek-v4-flash" }]) {
    manager.retarget(contextBudget({ contextLength: 12_000 }));
    const next = await manager.prepare(projectReasoning(raw, ref));
    assert.deepEqual(next.messages, initial.messages);
    assert.doesNotMatch(JSON.stringify(next), /Private replay|Only for model/);
  }
});

test("folding an old call cannot hide a pending approval with the same provider id", async () => {
  const pending: ModelMessage[] = [user, { role: "assistant", content: [
    { type: "tool-call", toolCallId: "reused", toolName: "runTerminalCommand", input: { command: "exact-command" } },
    { type: "tool-approval-request", toolCallId: "reused", approvalId: "approve" },
  ] }, { role: "tool", content: [{ type: "tool-approval-response", approvalId: "approve", approved: true }] }];
  const messages: ModelMessage[] = [{ role: "user", content: "1".repeat(6800) }, ...block("reused", 100),
    { role: "user", content: "previous" }, { role: "assistant", content: "previous answer" }, ...pending];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "S", summarize: async () => "Earlier" });
  for (let step = 0; step < 2; step++) {
    const sent = await manager.prepare(messages);
    assert.deepEqual(sent.messages.slice(-3), pending);
    assert.doesNotMatch(JSON.stringify(sent.messages), /test-reused/);
  }
  assert.equal(manager.report.compactions, 1);
});

test("identities from a previous summary cannot hide a new step or an unfinished approval", async () => {
  const create = () => createStepContext({ budget: contextBudget({ contextLength: 12_000 }), system: "system",
    handoff: { state: "Earlier work", calls: ["old"] }, summarize: async () => "summary" });
  const manager = create();
  await manager.prepare([user]);
  const current = block("old", 10);
  assert.deepEqual((await manager.prepare([user, ...current])).messages.slice(-2), current);
  const pending: ModelMessage[] = [user, { role: "assistant", content: [
    { type: "tool-call", toolCallId: "old", toolName: "runTerminalCommand", input: { command: "needs approval" } },
    { type: "tool-approval-request", toolCallId: "old", approvalId: "decision" },
  ] }];
  assert.deepEqual((await create().prepare(pending)).messages.slice(-2), pending);
});

test("successive tool steps compact completed pairs while preserving the user and newest protocol verbatim", async () => {
  const messages = [user, ...bulkyBlock("one"), ...bulkyBlock("two")];
  const original = structuredClone(messages), folded: string[][] = [];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "Follow user constraints.",
    summarize: async (records, previous) => { folded.push(records); return previous + "\nAPI unchanged. src/math.ts has TS2304; tests failed; next fix and verify."; } });
  const first = await manager.prepare(messages);
  assert.equal(first.messages.at(-3), user);
  assert.deepEqual(first.messages.slice(-2), messages.slice(-2));
  assert.match(first.messages[0].content as string, /tests failed/);
  assert.match(folded[0].join("\n"), /error TS2304 one/);
  messages.push(...bulkyBlock("three"));
  const next = await manager.prepare(messages);
  assert.ok(next.messages.includes(user));
  assert.deepEqual(next.messages.slice(-2), messages.slice(-2));
  assert.ok(!folded.slice(1).flat().some(record => record.includes("TS2304 one")), "already covered evidence is not folded again");
  assert.deepEqual(messages.slice(0, original.length), original);
  assert.equal(manager.report.checks, 2); assert.ok(manager.report.compactions >= 2);
});

test("compression failures retain labelled bounded evidence without replaying tool calls", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => { throw new Error("summary unavailable"); } });
  const messages = [user, ...bulkyBlock("failed"), ...bulkyBlock("current")];
  const result = await manager.prepare(messages);
  assert.equal(manager.report.degraded, true);
  assert.match(result.messages[0].content as string, /incomplete evidence/);
  assert.match(result.messages[0].content as string, /TS2304 failed/);
  assert.equal(result.messages.filter(message => message.role === "tool").length, 1);
  assert.ok(estimateContextTokens({ system: "system", messages: result.messages }) <= manager.report.budget.inputTokens);
});

test("after compacting history, project instructions and required input must still fit together", async () => {
  const projectInstructions = "0".repeat(4_000);
  const older: ModelMessage[] = [{ role: "user", content: "Historical details" }, { role: "assistant", content: "Acknowledged." }];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: projectInstructions, sizes: { projectInstructions },
    summarize: async () => "An older detail was acknowledged." });
  await assert.rejects(manager.prepare([...older, { role: "user", content: "1".repeat(4_000) }]), { code: "CONTEXT_LIMIT", message: /AGENTS\.md/ });
  assert.equal(manager.report.compactions, 1);
  assert.equal(manager.report.estimatedInputTokens, 0, "no oversized request was prepared");
});

test("saved user excerpts follow the committed boundary and yield to the pending approval in a smaller window", async () => {
  const history: { messageId: string; text: string }[] = [];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 32_000 }), system: "system",
    userHistory: () => history, summarize: async () => "Earlier discussion",
    onFold: async fold => {
      assert.equal(fold.coveredTurns, 1);
      await Promise.resolve();
      history.push({ messageId: "original", text: "Keep the initial document intact." });
    },
  });
  const messages: ModelMessage[] = [
    { role: "user", content: "Original request and app references" }, { role: "assistant", content: "Understood." }, user,
  ];
  const folded = await manager.prepare(messages, { force: true });
  assert.match(folded.messages[0].content as string, /original.*Keep the initial document intact/);
  assert.doesNotMatch(JSON.stringify(folded.messages), /app references/);
  const budget = contextBudget({ contextLength: 10_000 });
  manager.retarget(budget);
  const approval: ModelMessage = { role: "assistant", content: [
    { type: "tool-call", toolName: "editProjectFile", toolCallId: "pending", input: { content: "0".repeat(budget.triggerTokens) } },
    { type: "tool-approval-request", toolCallId: "pending", approvalId: "decision" },
  ] };
  const prepared = await manager.prepare([...messages, approval]);
  assert.deepEqual(prepared.messages.slice(1), [user, approval]);
  assert.doesNotMatch(JSON.stringify(prepared.messages), /Keep the initial document/);
  assert.equal(manager.report.compactions, 1);
  assert.ok(manager.report.estimatedInputTokens <= budget.inputTokens);
  assert.equal(history.length, 1);
});

test("a revision can keep the original request's source and tail without displacing the current instruction", async () => {
  const budget = contextBudget({ contextLength: 32_000, maxOutputTokens: 2048 });
  const history = [
    { messageId: "original", text: "Ship a table. " + "1".repeat(440) + " Cite the sources." },
    { messageId: "prior", text: "2".repeat(500) },
  ];
  const messages: ModelMessage[] = [
    { role: "user", content: history[0].text }, { role: "assistant", content: "Noted." },
    { role: "user", content: "Change the date only. Do not publish." },
  ];
  const context = createStepContext({ budget, system: "system", userHistory: () => history,
    summarize: async () => "An earlier draft was prepared." });
  const first = await context.prepare(messages, { force: true });
  assert.match(String(first.messages[0].content), /including sources and response format/);
  assert.ok(String(first.messages[0].content).includes(history[0].text));
  const latest = "1".repeat(budget.triggerTokens - context.report.estimatedInputTokens + 25) + messages[2].content;
  const step = await context.prepare([...messages.slice(0, 2), { role: "user", content: latest }]);
  const excerpt = String(step.messages[0].content);
  assert.match(excerpt, /grant no permission/);
  assert.match(excerpt, /original.*Ship a table.*Cite the sources/);
  assert.ok(!excerpt.includes(history[0].text));
  assert.equal(step.messages.at(-1)?.content, latest);
  assert.ok(context.report.estimatedInputTokens < budget.triggerTokens);
  assert.equal(context.report.compactions, 1);

  // Each added digit uses one token. At the exact trigger the current
  // excerpt must yield to a smaller one, then to its sources alone.
  let instruction = latest;
  for (const keepText of [true, false]) {
    instruction = "1".repeat(budget.triggerTokens - context.report.estimatedInputTokens) + instruction;
    const next = await context.prepare([...messages.slice(0, 2), { role: "user", content: instruction }]);
    assert.equal(next.messages.at(-1)?.content, instruction);
    const saved = context.delegationInput()!.requests;
    assert.deepEqual(saved.map(item => item.messageId), ["original", "prior"]);
    assert.equal(Boolean(saved[0].text), keepText);
    assert.match(String(next.messages[0].content), /original.*\n.*prior/);
    assert.ok(context.report.estimatedInputTokens < budget.triggerTokens);
    assert.equal(context.report.compactions, 1);
  }
});

test("older tool results are shortened to excerpts before any model call, keeping each call and result paired", async () => {
  const messages = [user, ...block("one"), ...block("two"), ...block("three")], original = structuredClone(messages);
  let summaries = 0;
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => { summaries++; return "state"; } });
  const { messages: prepared } = await manager.prepare(messages);
  assert.equal(summaries, 0, "excerpts were enough");
  assert.equal(manager.report.compactions, 0);
  assert.ok(manager.report.excerptedToolResults! >= 1);
  const calls = prepared.flatMap(message => Array.isArray(message.content) ? message.content.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []) : []);
  const results = prepared.flatMap(message => Array.isArray(message.content) ? message.content.flatMap(part => part.type === "tool-result" ? [part] : []) : []);
  assert.deepEqual(calls, ["one", "two", "three"]);
  assert.deepEqual(results.map(part => part.toolCallId), calls, "every call still has its result");
  assert.equal(results[0].output.type, "text");
  assert.match((results[0].output as { value: string }).value, /Historical tool record/);
  assert.match((results[0].output as { value: string }).value, /TS2304 one/, "a failure stays readable in the excerpt");
  assert.deepEqual(prepared.slice(-2), messages.slice(-2), "the newest interaction is untouched");
  assert.deepEqual(messages, original, "stored messages are not changed");
  // The same excerpts next step, so the prompt prefix stops changing.
  const again = await manager.prepare(messages);
  assert.deepEqual(again.messages, prepared);
});

test("a fold done before an approval pause is picked up again on resume, with no second model call", async () => {
  const messages = [user, ...bulkyBlock("one"), ...bulkyBlock("two")];
  const saved: { state: string; calls: string[] }[] = [];
  const paused = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "[Task state v1]\nchecked one", onFold: next => { saved.push(next); } });
  await paused.prepare(messages);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].calls.includes("one"));
  assert.ok(!saved[0].calls.includes("two"), "the newest interaction stays out of the fold");
  // A reload rebuilds the messages, so only identities carry over.
  let summaries = 0;
  const resumed = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", handoff: saved[0], summarize: async () => { summaries++; return "again"; } });
  const { messages: prepared } = await resumed.prepare(structuredClone(messages));
  assert.equal(summaries, 0);
  assert.match(prepared[0].content as string, /checked one/);
  assert.equal(JSON.stringify(prepared).includes('"toolCallId":"one"'), false, "folded work is not sent again");
  assert.equal(JSON.stringify(prepared).includes('"toolCallId":"two"'), true);
});

test("a turn whose folds are used up at once stops, instead of spending on every step", async () => {
  let summaries = 0;
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => { summaries++; return "state"; } });
  const messages: ModelMessage[] = [user];
  let refused: unknown = null;
  for (let step = 0; step < 30 && !refused; step++) {
    messages.push(...bulkyBlock(`read-${step}`));
    await manager.prepare(messages).catch(error => { refused = error; });
  }
  assert.equal((refused as { code?: string } | null)?.code, "CONTEXT_LIMIT");
  assert.ok(summaries <= 9, `stopped after ${summaries} summaries`);

  // The same number of folds with room to work between them is an ordinary long turn.
  const steady = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "state" });
  const small: ModelMessage[] = [user];
  for (let step = 0; step < 60; step++) {
    small.push(...bulkyBlock(`read-${step}`).map((message, index) => index === 0 ? { ...message, content: (message.content as { input: unknown }[]).map(part => ({ ...part, input: { command: `node ${step}`, script: `progress ${"0".repeat(22)}\n`.repeat(25) } })) } as ModelMessage : message));
    await steady.prepare(small);
  }
  assert.ok(steady.report.compactions >= 8, `folded ${steady.report.compactions} times`);

  // Not in a row, but a summary every two or three steps costs as much as the work.
  let spacedSummaries = 0;
  const spaced = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => { spacedSummaries++; return "state"; } });
  const growing: ModelMessage[] = [user];
  let stopped: unknown = null;
  for (let step = 0; step < 30 && !stopped; step++) {
    growing.push(...bulkyBlock(`read-${step}`));
    for (let pass = 0; pass < (step % 2 ? 3 : 2) && !stopped; pass++) await spaced.prepare(growing).catch(error => { stopped = error; });
  }
  assert.equal((stopped as { code?: string } | null)?.code, "CONTEXT_LIMIT");
  assert.ok(spacedSummaries <= 9, `stopped after ${spacedSummaries} summaries`);
});

test("a request sent without tools carries tool records as text, keeping what they found", () => {
  const messages = [user, ...block("one", 100), { role: "assistant", content: [{ type: "text", text: "Answered" }] } as ModelMessage, { role: "user", content: "Next" } as ModelMessage];
  const result = withoutToolRecords(messages);
  assert.deepEqual(result.map(message => message.role), ["user", "assistant", "assistant", "user"]);
  assert.match(result[1].content as string, /TS2304 one/);
  assert.equal(JSON.stringify(result).includes('"tool-call"'), false);
  assert.equal(result[2], messages[3], "messages without records are left alone");
});

test("pending approvals and their complete input are never shortened to force a request through", async () => {
  const pending: ModelMessage = { role: "assistant", content: [
    { type: "tool-call", toolName: "runTerminalCommand", toolCallId: "pending", input: { command: "0".repeat(16_000) } },
    { type: "tool-approval-request", approvalId: "approve", toolCallId: "pending" },
  ] };
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "summary" });
  const messages = [user, ...block("completed"), pending];
  await assert.rejects(manager.prepare(messages), { code: "CONTEXT_LIMIT" });
  assert.equal(JSON.stringify(pending).includes("0".repeat(16_000)), true);
  assert.deepEqual(modelHistoryRecords(block("evidence")).some(record => record.includes('"exitCode":2')), true);
});

test("cancellation during compaction leaves source messages intact and prevents the next request", async () => {
  const controller = new AbortController();
  const messages = [user, ...bulkyBlock("one"), ...bulkyBlock("two")], original = structuredClone(messages);
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", signal: controller.signal,
    summarize: async () => { controller.abort(); return "obsolete summary"; } });
  await assert.rejects(manager.prepare(messages), { name: "AbortError" });
  assert.equal(manager.report.compactions, 0);
  assert.deepEqual(messages, original);
});

test("completed calls packed beside a pending approval can be folded by identity without altering its command", async () => {
  // The bulk is in the calls, so excerpts of the results would not make room.
  const completed = ["old-1", "old-2", "old-3"].map(id => bulkyBlock(id));
  const oldCalls = completed.map(([call]) => (call.content as Exclude<ModelMessage["content"], string>)[0]);
  const oldResults = completed.map(([, result]) => (result.content as Exclude<ModelMessage["content"], string>)[0]);
  const pending = { type: "tool-call" as const, toolName: "runTerminalCommand", toolCallId: "pending", input: { command: "echo exact-command" } };
  const messages: ModelMessage[] = [user, { role: "assistant", content: [...oldCalls, pending,
    { type: "tool-approval-request", toolCallId: "pending", approvalId: "approval" },
  ] as Extract<ModelMessage, { role: "assistant" }>["content"] }, { role: "tool", content: [...oldResults,
    { type: "tool-approval-response", approvalId: "approval", approved: true },
  ] as Extract<ModelMessage, { role: "tool" }>["content"] }];
  const source = structuredClone(messages);
  const summarized: string[] = [];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async records => {
    summarized.push(...records);
    return "Task state: previous build failed. Next: execute the approved exact command.";
  } });
  const prepared = await manager.prepare(messages);
  assert.match(JSON.stringify(prepared.messages), /exact-command/);
  assert.match(JSON.stringify(prepared.messages), /tool-approval-response/);
  assert.match(summarized.join("\n"), /TS2304 old-1[\s\S]*TS2304 old-2/);
  assert.doesNotMatch(summarized.join("\n"), /old-3|exact-command/);
  assert.deepEqual(prepared.messages.slice(-2), [
    { role: "assistant", content: [oldCalls[2], pending, { type: "tool-approval-request", toolCallId: "pending", approvalId: "approval" }] },
    { role: "tool", content: [oldResults[2], { type: "tool-approval-response", approvalId: "approval", approved: true }] },
  ]);
  const forced = await manager.recoverFromOverflow();
  assert.doesNotMatch(JSON.stringify(forced), /progress/);
  assert.match(JSON.stringify(forced), /exact-command/);
  assert.equal(manager.report.lastFold?.reason, "provider");
  assert.deepEqual(messages, source);
});

test("an overflow recovery raises the scale and folds completed work before the step is resent", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 1_000_000 }), system: "system", calibration: 0.5, summarize: async () => "state" });
  const messages = [user, ...block("one"), ...block("two")];
  await manager.prepare(messages);
  assert.equal(manager.report.compactions, 0);
  const before = manager.report.usageCalibration;
  const resent = await manager.recoverFromOverflow();
  assert.equal(manager.report.overflowRecoveries, 1);
  assert.equal(manager.report.usageCalibration, before * 2, "at most the 2x the estimate can have been lowered by");
  assert.equal(manager.report.compactions, 1);
  assert.ok(resent.length < messages.length);
  assert.deepEqual(resent.slice(-2), messages.slice(-2));
});

test("a changed step notice must save input tokens before a refused step is resent", async () => {
  const refusal = new Error("Prompt is too long");
  const note = (content: string): ModelMessage => ({ role: "user", content });
  for (const replacement of ["23", "2"]) {
    const manager = createStepContext({ budget: contextBudget({ contextLength: 16_000 }), system: "system", summarize: async () => "state" });
    manager.setStepNotes([note("10")], [note(replacement)]);
    const first = await manager.prepare([user]);
    const size = (messages: ModelMessage[]) => estimateContextTokens({ system: "system", messages });
    const next = [user, note(replacement)];
    const recovery = manager.recoverFromOverflow(refusal);
    if (replacement === "23") {
      assert.equal(size(next), size(first.messages));
      await assert.rejects(recovery, error => error === refusal);
    } else {
      assert.equal(size(next), size(first.messages) - 1);
      assert.deepEqual(await recovery, next, "a higher calibration does not hide a real reduction");
    }
  }
});

test("overflow recovery keeps its count but does not pin a replacement model's calibration", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 16_000 }), system: "system", summarize: async () => "state" });
  const question: ModelMessage = { role: "user", content: "1".repeat(1500) };
  await manager.prepare([question]);
  await manager.recoverFromOverflow();
  manager.observeUsage(896);
  assert.ok(manager.report.usageCalibration > 1);
  manager.retarget(contextBudget({ contextLength: 10_000 }));
  await manager.prepare([question]);
  manager.observeUsage(896);
  assert.equal(manager.report.overflowRecoveries, 1);
  assert.ok(manager.report.usageCalibration < 1);
  const answer: ModelMessage = { role: "assistant", content: "2".repeat(8000) };
  assert.deepEqual((await manager.prepare([question, answer])).messages, [question, answer]);
});

test("only a provider's own window refusal counts as a context overflow", async () => {
  const { isContextOverflow } = await import("@/lib/models/context-overflow");
  const { ApiError } = await import("@/lib/server/api-error");
  assert.equal(isContextOverflow(Object.assign(new Error("This endpoint's maximum context length is 8192 tokens"), { statusCode: 400 })), true);
  assert.equal(isContextOverflow(Object.assign(new Error("prompt is too long: 210000 tokens > 200000 maximum"), { statusCode: 400 })), true);
  assert.equal(isContextOverflow(Object.assign(new Error("Bad request"), { statusCode: 400, data: { error: { code: "context_length_exceeded" } } })), true);
  assert.equal(isContextOverflow(Object.assign(new Error("maximum context length"), { statusCode: 503 })), false);
  assert.equal(isContextOverflow(Object.assign(new Error("Invalid tool schema"), { statusCode: 400 })), false);
  assert.equal(isContextOverflow(new ApiError({ code: "CONTEXT_LIMIT", message: "maximum context length" })), false, "a planned refusal is not recovered from");
});

test("only an explicit context refusal refits a request and changes its calibration", async () => {
  const { createModelRuntime } = await import("@/lib/agent/model-runtime");
  const invalid: unknown[] = [
    { statusCode: 400, message: "Unsupported parameter context_window" },
    { statusCode: 400, message: "Unknown field maximum context length" },
    { statusCode: 400, message: "Invalid tool schema", responseBody: JSON.stringify({
      error: { message: "Bad tool definition", param: "tools[0].context_length" },
      request: { description: "Prompt is too long" },
    }) },
    { statusCode: 400, data: { error: { code: "unsupported_parameter", message: "Prompt is too long" } } },
    { statusCode: 400, responseBody: JSON.stringify({ error: { type: "unsupported_parameter", message: "The input is too long" } }) },
    { statusCode: 400, data: { error: { param: "max_tokens", message: "This model's maximum context length is 8192 tokens" } } },
    { statusCode: 400, param: "tools[0].description", message: "The input is too long" },
    new Error("Invalid tool definition: unexpected text 'prompt is too long'"),
    new Error("max_tokens cannot exceed the model's maximum context window."),
    new Error(JSON.stringify({ error: { message: "Invalid tool definition" }, tool: { description: "Input too long" } })),
    { statusCode: 400, message: "Too many tokens in the tool description" },
    new DOMException("Prompt is too long", "AbortError"),
  ];
  const overflow = [
    { statusCode: 400, message: "Bad request", responseBody: JSON.stringify({ error: { code: "context_length_exceeded" } }) },
    { statusCode: 400, code: "ERR_BAD_REQUEST", responseBody: JSON.stringify({ error: { code: "context_length_exceeded" } }) },
    { statusCode: 400, data: { error: { param: "messages", type: "invalid_request_error", message: "Request exceeds model context length" } } },
    { statusCode: 413, data: { error: { message: "The request exceeds the model's context window." } } },
    { error: { code: "context_length_exceeded" } },
    new Error("context_length_exceeded"),
    "The input is too long",
    new Error("Prompt is too long: 34000 tokens > 32000 maximum"),
  ];
  for (const error of [...invalid, ...overflow]) {
    const runtime = createModelRuntime({});
    const step = createStepContext({ budget: contextBudget({ contextLength: 32_000 }), system: "system", summarize: async () => "state" });
    const { messages } = await step.prepare([user, ...block("one"), ...block("two")]);
    const scale = step.report.usageCalibration;
    let resends = 0;
    const result = runtime.recover(async () => { throw error; }, step.recoverFromOverflow, async fitted => {
      resends++;
      assert.ok(fitted.length < messages.length);
    });
    if (invalid.includes(error)) {
      await assert.rejects(result, thrown => thrown === error);
      assert.equal(resends, 0);
      assert.equal(step.report.overflowRecoveries, undefined);
      assert.equal(step.report.usageCalibration, scale);
    } else {
      await result;
      assert.equal(resends, 1);
      assert.equal(step.report.overflowRecoveries, 1);
      assert.ok(step.report.usageCalibration > scale);
    }
  }
});

test("a cancellation after a provider refusal prevents refitting and resubmission", async () => {
  const { createModelRuntime } = await import("@/lib/agent/model-runtime");
  const stop = new AbortController();
  const runtime = createModelRuntime({ signal: stop.signal });
  await assert.rejects(runtime.recover(async () => {
    stop.abort();
    throw new Error("Prompt is too long");
  }, async () => assert.fail("cancelled request was refitted"), async () => assert.fail("cancelled request was resent")), { name: "AbortError" });
});

test("the composer reads the latest valid context report, including scales below one", async () => {
  const { latestContextReport } = await import("@/lib/chat/context-report");
  const budget = contextBudget({ contextLength: 200_000 });
  const report = { checks: 2, compactions: 1, degraded: false, estimatedInputTokens: 50_000, usageCalibration: 0.6, budget };
  const messages = [
    { id: "a", role: "assistant", parts: [], metadata: { contextBudget: { ...report, estimatedInputTokens: 10 } } },
    { id: "b", role: "assistant", parts: [], metadata: { contextBudget: report } },
    { id: "c", role: "user", parts: [] },
  ] as unknown as UIMessage[];
  const latest = latestContextReport(messages);
  assert.equal(latest?.estimatedInputTokens, 50_000);
  assert.equal(latest?.budget.triggerTokens, budget.triggerTokens);
  assert.equal(latestContextReport([{ id: "x", role: "assistant", parts: [], metadata: { contextBudget: { checks: -1 } } }] as unknown as UIMessage[]), null);
});

test("images are estimated from their dimensions, other binary data per byte", () => {
  const png = (width: number, height: number, bytes = 2_000_000) => {
    const data = new Uint8Array(bytes);
    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(data.buffer).setUint32(16, width); new DataView(data.buffer).setUint32(20, height);
    return data;
  };
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, ...new Array(200).fill(0)]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, ...new Array(50_000).fill(0)]);
  const webp = new Uint8Array(40); webp.set([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBPVP8X")]); webp.set([0x7f, 0x07, 0x00, 0x37, 0x04, 0x00], 24);
  assert.deepEqual(imageDimensions(png(4000, 3000)), { width: 4000, height: 3000 });
  assert.deepEqual(imageDimensions(gif), { width: 320, height: 240 });
  assert.deepEqual(imageDimensions(jpeg), { width: 1280, height: 720 });
  assert.deepEqual(imageDimensions(webp), { width: 1920, height: 1080 });
  // A 4000x3000 photo is resized to 2048x1536 before encoding: thousands of tokens, not millions.
  assert.equal(estimateImageTokens(png(4000, 3000)), Math.ceil(2048 * 1536 / 750));
  assert.equal(estimateImageTokens(jpeg), Math.ceil(1280 * 720 / 750));
  // Compression changes transport size, not the number of pixels.
  assert.equal(estimateImageTokens(gif), Math.ceil(320 * 240 / 750));
  assert.equal(estimateImageTokens(png(4000, 3000, 1000)), estimateImageTokens(png(4000, 3000)));
  assert.equal(estimateImageTokens(new Uint8Array(5000)), 5000);
  const binary = new Uint8Array(8192).fill(255);
  const sizes = [binary, binary.buffer, Buffer.from(binary)].map(data => estimateContextTokens({ type: "file", mediaType: "application/pdf", data }));
  assert.equal(new Set(sizes).size, 1);
  assert.ok(sizes[0] > 8192 && sizes[0] < 8700);
  const photo = estimateContextTokens({ content: [{ type: "file", mediaType: "image/png", data: png(4000, 3000) }] });
  assert.ok(photo < 5000, `photo estimated at ${photo}`);
});

test("JPEG dimensions beyond multiple metadata blocks count consistently across message formats", () => {
  const metadata = Buffer.alloc(48_004);
  metadata.set([0xff, 0xe1, 0xbb, 0x82]);
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), metadata, metadata,
    Buffer.from([0xff, 0xff, 0xc2, 0, 17, 8, 0x0b, 0xd0, 0x0f, 0xc0]), Buffer.alloc(100)]);
  const base64 = bytes.toString("base64");
  const visualTokens = Math.ceil(2048 * 1536 / 750);
  const file = (data: Uint8Array | string) => ({ type: "file" as const, mediaType: "image/jpeg", data });
  for (const data of [bytes, new Uint8Array(bytes), base64, "data:image/jpeg;base64," + base64]) {
    const prompt: ModelMessage[] = [{ role: "user", content: [file(data)] }];
    assert.deepEqual(stepImageStats(prompt), { count: 1, visualTokens, encodedBytes: base64.length });
    const cost = estimateContextTokens({ prompt });
    assert.ok(cost >= visualTokens && cost < visualTokens + 500, String(cost));
    assert.throws(() => assertContextFits(contextBudget({ contextLength: 4096 }), { prompt }), { code: "CONTEXT_LIMIT" });
  }
  assert.equal(estimateImageTokens(bytes.subarray(0, 70_000).toString("base64")), 70_000);
  const url = "data:image/jpeg;base64," + base64;
  const image: ModelMessage = { role: "user", content: [{ type: "image", image: url }] };
  assert.equal(stepImageStats([image]).visualTokens, visualTokens);
  assert.ok(estimateContextTokens({ messages: [image] }) < visualTokens + 500);
  assert.ok(estimateContextTokens({ prompt: [{ role: "user", content: [{ type: "text", text: url }] }] }) > 30_000);
  assert.ok(estimateContextTokens({ type: "tool-result", output: { type: "json", value: { type: "image-data", data: base64 } } }) > 30_000);
  assert.ok(estimateContextTokens({ prompt: [{ role: "user", content: [{ type: "text", text: base64 }] }] }) > 30_000);
  assert.ok(estimateContextTokens({ messages: [{ role: "tool", content: [{ type: "tool-result", output: { type: "json", value: file(base64) } }] }] }) > 30_000);
  assert.ok(estimateContextTokens({ type: "file", mediaType: "application/pdf", data: base64 }) > 30_000);
});

test("zero usage cannot erase a prefix and changed messages cannot inherit its count", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 4096 }), system: "S", summarize: async () => "state" });
  const prefix: ModelMessage = { role: "user", content: "2".repeat(1800) };
  await manager.prepare([prefix]);
  const legacy = latestContextReport([{ id: "legacy", role: "assistant", parts: [], metadata: { contextBudget: { ...manager.report, measuredInputTokens: 0 } } }]);
  assert.equal(legacy?.measuredInputTokens ?? legacy?.estimatedInputTokens, manager.report.estimatedInputTokens);
  manager.observeUsage(0);
  assert.equal(manager.observedRatio(), null);
  await manager.prepare([prefix, { role: "assistant", content: "Yes" }]);
  assert.ok(manager.report.estimatedInputTokens > 1800);
  await manager.prepare([prefix]);
  manager.observeUsage(1800);
  await manager.prepare([{ ...prefix }]);
  assert.equal(manager.report.estimatedInputTokens, 1800);
  manager.observeUsage(undefined);
  assert.equal(manager.report.observedRatio, undefined);
  await assert.rejects(manager.prepare([{ ...prefix, content: "2".repeat(4000) }]), { code: "CONTEXT_LIMIT" });
});

test("step reports use budget without displacing the user request and survive an overflow retry", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 8192 }), system: "S", summarize: async () => "prior work" });
  const messages: ModelMessage[] = [user, { role: "assistant", content: "0".repeat(4500) }, { role: "user", content: "Continue" }];
  await manager.prepare(messages);
  manager.observeUsage(manager.report.estimatedInputTokens);
  const note: ModelMessage = { role: "user", content: "report " + "1".repeat(1300) };
  manager.setStepNotes([note]);
  const sent = await manager.prepare(messages);
  assert.equal(manager.report.compactions, 1);
  assert.deepEqual(sent.messages.slice(-2), [messages[2], note]);
  assert.deepEqual((await manager.recoverFromOverflow()).slice(-2), [messages[2], note]);
  manager.setStepNotes([]);
  assert.deepEqual((await manager.prepare(messages)).messages.at(-1), messages[2]);
});

test("a large handoff can require folding the remaining completed exchange", async () => {
  const messages: ModelMessage[] = [1300, 1300, 1400, 1400, 200].map((size, i) => ({
    role: i % 2 ? "assistant" : "user", content: "1".repeat(size),
  }));
  const folds: { records: string[]; previous: string }[] = [];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 8192 }), system: "S",
    summarize: async (records, previous) => { folds.push({ records, previous }); return "2".repeat(2490); } });
  const result = await manager.prepare(messages);
  assert.equal(folds.length, 2);
  assert.equal(folds[1].previous, "2".repeat(2490));
  assert.equal(folds[1].records.length, 2);
  assert.ok(folds[1].records.every(record => record.includes("1".repeat(1400))));
  assert.deepEqual(result.messages.at(-1), messages.at(-1));
  assert.ok(manager.report.estimatedInputTokens <= manager.report.budget.inputTokens);
});

test("a new photo can displace the previous completed turn only when necessary", async () => {
  const { phonePhoto } = await import("../helpers/photo-fixture");
  const photo: ModelMessage = { role: "user", content: [{ type: "text", text: "Read this" }, { type: "image", image: await phonePhoto() }] };
  const manager = createStepContext({ budget: contextBudget({ contextLength: 8192 }), system: "S", summarize: async records => {
    assert.match(records.join(" "), /prior answer/);
    return "Prior work saved";
  } });
  const history: ModelMessage[] = [user, { role: "assistant", content: "prior answer " + "1".repeat(2400) }];
  const short: ModelMessage[] = [user, { role: "assistant", content: "1".repeat(820) }, photo];
  await manager.prepare(short);
  assert.ok(manager.report.estimatedInputTokens >= manager.report.budget.triggerTokens);
  assert.equal(manager.report.compactions, 0);
  const result = await manager.prepare([...history, photo]);
  assert.equal(manager.report.compactions, 1);
  assert.equal(manager.report.degraded, false);
  assert.deepEqual(result.messages.at(-1), photo);
  assert.ok(manager.report.breakdown!.messages < manager.report.imageInput!.visualTokens + 256);
  assert.match(JSON.stringify(result.messages[0]), /Prior work saved/);
  const small = createStepContext({ budget: contextBudget({ contextLength: 4096 }), system: "S", summarize: async () => "state" });
  await assert.rejects(small.prepare([photo]), { code: "CONTEXT_LIMIT" });
});

test("a provider count far below the estimate keeps a positive ratio, so the turn's report is still saved", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 1_000_000 }), system: "system", summarize: async () => "state" });
  await manager.prepare([user, ...bulkyBlock("one"), ...bulkyBlock("two")]);
  manager.observeUsage(1);
  assert.ok(manager.report.observedRatio! > 0, `ratio ${manager.report.observedRatio}`);
  assert.ok(contextReportSchema.safeParse(manager.report).success, "the report parses as it is saved");
  manager.observeUsage(0);
  assert.equal(manager.report.observedRatio, undefined, "a count of zero compares nothing");
  assert.ok(contextReportSchema.safeParse(manager.report).success);
});

test("a shortened report search keeps whole matches and pending counts ahead of routine metadata", async () => {
  const { historicalToolText } = await import("@/lib/chat/tool-history");
  const matches = [0, 1000, 2000].map(start => ({ start, matchStart: start + 3, text: "   Line " + start + ": " + "\n".repeat(325) }));
  const output = { id: "sa_review", previousId: null, title: "Review", status: "done", background: true,
    seconds: 9, currentStep: null, toolCalls: 3, matches, more: false, notRunCount: 2, error: null };
  const part = { type: "dynamic-tool", toolName: "checkSubagents", state: "output-available", toolCallId: "search",
    input: { id: output.id, search: "Line" }, output } as const;
  const text = historicalToolText(part, 1600);
  assert.ok(text.length <= 1600);
  const kept = JSON.parse(text.split("\n").at(-1)!);
  assert.equal(kept.id, output.id);
  assert.equal(kept.notRunCount, 2);
  assert.equal(kept.search, "Line");
  assert.equal(kept.more, true);
  assert.ok(kept.matches.length > 0 && kept.matches.length < matches.length);
  assert.deepEqual(kept.matches, matches.slice(0, kept.matches.length));
  assert.equal(kept.nextSearchOffset, matches[kept.matches.length].matchStart);
  assert.equal(matches.length, 3);
  const partial = { ...part, output: { ...output, searchOffset: 2, literalHits: 3, hitsPerPassage: [1, 1, 1], firstMatchStart: 3,
    lastMatchStart: 2003, more: true, nextSearchOffset: 3003 } };
  const shortened = JSON.parse(historicalToolText(partial, 1600).split("\n").at(-1)!);
  assert.equal(shortened.search, "Line");
  assert.equal(shortened.searchOffset, 2);
  assert.equal(shortened.literalHits, undefined);
  assert.equal(shortened.hitsPerPassage, undefined);
  assert.equal(shortened.lastMatchStart, undefined);
  assert.equal(shortened.nextSearchOffset, matches[shortened.matches.length].matchStart);
  const whole = JSON.parse(historicalToolText(partial, 4000).split("\n").at(-1)!);
  assert.equal(whole.searchOffset, 2);
  assert.equal(whole.literalHits, 3);
  assert.deepEqual(whole.hitsPerPassage, [1, 1, 1]);
  assert.equal(whole.firstMatchStart, 3);
  assert.equal(whole.lastMatchStart, 2003);
  assert.equal(whole.nextSearchOffset, 3003);
  const legacy = { ...part, output: { ...output, matches: matches.map(({ start, text }) => ({ start, text })) } };
  assert.equal(JSON.parse(historicalToolText(legacy, 1600).split("\n").at(-1)!).nextSearchOffset, undefined);
  const miss = historicalToolText({ ...part, output: { ...output, matches: [] } }, 1600);
  assert.equal(JSON.parse(miss.split("\n").at(-1)!).more, false);
});

test("escaped report queries in paired history still leave room for the first passage", async () => {
  const { historicalToolText } = await import("@/lib/chat/tool-history");
  const { searchReport } = await import("@/lib/agents/report-context");
  const search = "\u0001".repeat(120);
  const view = { id: "escaped", title: "Text", status: "done" as const, report: search.repeat(4), notRun: [], error: null };
  const page = searchReport(view, search)!;
  let retained: number | undefined;
  const text = historicalToolText({ type: "dynamic-tool", toolName: "checkSubagents", state: "output-available", toolCallId: "search",
    input: { id: view.id, search }, output: { id: view.id, status: view.status, ...page } }, 1600, count => { retained = count; });
  const shown = JSON.parse(text.split("\n").at(-1)!);
  assert.ok(text.length <= 1600);
  assert.equal(shown.matches.length, 1);
  assert.ok(shown.nextSearchOffset > 0);
  assert.deepEqual(shown.matches[0], page.matches[0]);
  if (page.matches.length > 1) assert.equal(retained, 1);
  const hidden = historicalToolText({ type: "dynamic-tool", toolName: "checkSubagents", state: "output-available",
    toolCallId: "\u0002".repeat(128), input: { id: view.id, search }, output: { id: view.id, status: view.status, ...page } },
    1600, count => { retained = count; });
  assert.doesNotMatch(hidden, /nextSearchOffset/);
  assert.equal(retained, 0);
});

test("a shortened sub-agent page advances only past the fragment the model can still see", async () => {
  const { reportPage } = await import("@/lib/agents/report-context");
  const source = { id: "sa_report", title: "Report", status: "done" as const, report: "Review evidence. ".repeat(1000), notRun: [], error: null };
  const page = reportPage(source);
  assert.ok(page && "fragment" in page && page.fragment);
  const context = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "X".repeat(9800), summarize: async () => "Summary" });
  const result = await context.prepare([user,
    { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId: "check", input: { id: source.id } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId: "check",
      output: { type: "json", value: { id: source.id, title: source.title, status: source.status, ...page } } }] },
  ]);
  const message = result.messages.at(-1);
  assert.ok(message?.role === "tool");
  const part = message.content[0];
  assert.ok(part.type === "tool-result" && part.output.type === "text");
  const shown = JSON.parse(part.output.value.split("\n").at(-1)!);
  assert.ok(shown.fragment && page.fragment.startsWith(shown.fragment));
  assert.equal(shown.nextOffset, shown.fragment.length);
  const more = reportPage(source, shown.nextOffset);
  assert.ok(more && "fragment" in more);
  assert.ok(JSON.stringify({ report: source.report, notRun: [] }).startsWith(shown.fragment + more.fragment));
});


test("optional historical quotes yield before live evidence and its reader", async () => {
  const budget = contextBudget({ contextLength: 10_000 });
  const context = createStepContext({ budget, system: "system", summarize: async () => "Earlier discussion",
    userHistory: () => [{ messageId: "old", text: "Old request " + "1".repeat(300) }] });
  const messages: ModelMessage[] = [{ role: "user", content: "Old" }, { role: "assistant", content: "OK" }, user];
  const first = await context.prepare(messages, { force: true });
  assert.match(JSON.stringify(first.messages), /Old request/);
  const offers: boolean[] = [];
  // Cross the trigger only when the optional quotes accompany the report.
  const body = "1".repeat(budget.triggerTokens - context.report.estimatedInputTokens);
  context.setStepNotes([{ role: "user", content: "Live report " + body }],
    [{ role: "user", content: "Receipt" }]);
  const result = await context.prepare(messages, { selectTools: (_, expanded) => {
    offers.push(expanded);
    return { tools: expanded ? [{ name: "checkSubagents" }] : undefined };
  } });
  assert.deepEqual(offers, [true]);
  assert.match(JSON.stringify(result.messages), /Live report/);
  assert.doesNotMatch(JSON.stringify(result.messages), /Old request/);
});

test("a report yields room to the user's latest instructions before triggering a fold", async () => {
  const { reportNotice, reportPreview } = await import("@/lib/agents/report-context");
  const budget = contextBudget({ contextLength: 10_000 });
  const context = createStepContext({ budget, system: "system", summarize: async () => assert.fail("no fold needed") });
  const report = reportPreview({ id: "sa_late", status: "done", title: "Review", report: "Long result. ".repeat(3000), notRun: [], error: null });
  const notes = (room: number): ModelMessage[] => [
    { role: "user", content: reportNotice([report], 0, room) }, { role: "user", content: "Keep the original." },
  ];
  context.setStepNotes(notes(budget.inputTokens), notes(0));
  const question: ModelMessage = { role: "user", content: "0".repeat(6250) };
  const offers: boolean[] = [];
  const result = await context.prepare([question], { selectTools: (_, expanded) => {
    offers.push(expanded);
    return { tools: expanded ? [{ name: "checkSubagents", description: "0".repeat(900) }] : undefined };
  } });
  assert.deepEqual(offers, [true, false]);
  assert.equal(context.report.breakdown?.tools, 0);
  assert.deepEqual(result.messages, [question, ...notes(0)]);
  assert.match(JSON.stringify(result.messages), /checkSubagents.*sa_late/);
});
