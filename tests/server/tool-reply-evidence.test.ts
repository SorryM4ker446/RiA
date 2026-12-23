import assert from "node:assert/strict";
import { after, test } from "node:test";
import { convertToModelMessages, type ModelMessage, type UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences } from "../helpers/model-library";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const { parseChatRequest } = await import("@/lib/chat/request");
const { buildSystemPrompt, prepareModelContext } = await import("@/lib/chat/model-context");
const { createStepContext, modelHistoryRecords } = await import("@/lib/chat/step-context");
const { contextBudget } = await import("@/lib/models/context-budget");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
after(async () => { await db.$disconnect(); cleanup(); });

test("tool evidence remains available to the current step, follow-up requests and summarization", async () => {
  await seedTestModelPreferences(db);
  const system = buildSystemPrompt(true);
  const ask = { id: "ask", role: "user", parts: [{ type: "text", text: "Set up the folders and review them." }] } satisfies UIMessage;
  const items = ["written", "needs-check", "not-run"].map((outcome, i) => ({ path: "folder-" + i, outcome }));
  const operations = items.map(({ path }) => ({ operation: "mkdir", path }));
  const tools = [
    { toolName: "organizeProjectFile", toolCallId: "folders", state: "output-available" as const,
      input: { grantId: "workspace", ...operations[0], additional: operations.slice(1) },
      output: { grantId: "workspace", cwd: "/project", runId: "run-folders", status: "partial", items, fileChanges: { complete: false, files: [] } } },
    { toolName: "runSubagent", toolCallId: "review", state: "output-available" as const,
      input: { title: "Review", task: "Check the folder layout." },
      output: { id: "review-id", status: "failed", error: "Unable to review the layout" } },
  ];
  const text = "One folder was created. Verification and review remain incomplete.";
  const answer = { id: "answer", role: "assistant", parts: tools.map(({ toolName, ...part }) => ({ type: `tool-${toolName}`, ...part })) } satisfies UIMessage;
  const manager = createStepContext({ budget: contextBudget({ contextLength: 64000 }), system, summarize: async () => assert.fail("no fold needed") });
  const current = await manager.prepare(await convertToModelMessages([ask, answer]));
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text, tools });
  const stored = mapStoredMessagesToUI([{ id: "answer", clientMessageId: null, role: "assistant", status: "success", content }]).uiMessages;
  const followUp = "List the outcome for each path, including those not attempted.";
  const request = await parseChatRequest({ messages: [ask, ...stored, { id: "next", role: "user", parts: [{ type: "text", text: followUp }] }] });
  const later = await prepareModelContext(request);
  const results = (messages: ModelMessage[]) => messages.flatMap(message => message.role === "tool"
    ? message.content.flatMap(part => part.type === "tool-result" ? [part.output] : []) : []);
  assert.deepEqual(results(current.messages), tools.map(({ output }) => ({ type: "json", value: output })));
  assert.deepEqual(results(later.modelMessages), results(current.messages));
  assert.ok(JSON.stringify(later.modelMessages).includes(followUp));
  const evidence = modelHistoryRecords(later.modelMessages).join("\n");
  for (const fact of ["run-folders", "partial", "review-id", "failed", "Unable to review the layout"]) assert.ok(evidence.includes(fact), fact);
  for (const item of items) assert.ok(evidence.includes(JSON.stringify(item)), item.path);
});
