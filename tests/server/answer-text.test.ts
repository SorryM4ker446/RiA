import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { finalStepText, savedAnswerText, savedFinalStepText, visibleAnswerText } from "@/lib/ai/answer-text";
import { encodePersistedAssistantToolMessage, stepsOfMessage } from "@/lib/ai/ui-message";
import { mapStoredMessagesToUI, readText } from "@/features/chat/page-utils";
import { replayedInTail, replyPresentation } from "@/features/chat/reply-presentation";
import { replyStages } from "@/features/chat/steering-display";

const text = (text: string, phase?: string): Extract<UIMessage["parts"][number], { type: "text" }> => ({
  type: "text", text, state: "done", ...(phase ? { providerMetadata: { riaDisplay: { phase } } } : {}),
});
const step = { type: "step-start" } as const;
const tool = (toolCallId: string) => ({ type: "tool-search", toolCallId, input: {}, output: {}, state: "output-available" } as const);
const message = (...parts: UIMessage["parts"]): UIMessage => ({ id: "answer", role: "assistant", parts });
const view = (reply: UIMessage) => visibleAnswerText(reply, readText(reply));

test("the complete record and body share one ordered set of ranges live, on persistence and after reload", () => {
  const reply = message(step, text("  查资料。"), tool("a"), step, text("复核。"), tool("b"), step,
    text("## 结论\r\n"), text("**答"), text("案**\n"));
  const expected = { full: "查资料。\n\n复核。\n\n## 结论\r\n**答案**", earlier: "查资料。\n\n复核。", body: "## 结论\r\n**答案**",
    sections: ["查资料。", "复核。", "## 结论\r\n**答案**"] };
  assert.deepEqual(view(reply), expected);
  const stored = { text: readText(reply), steps: stepsOfMessage(reply.parts) };
  assert.equal(stored.text, "查资料。复核。## 结论\r\n**答案**");
  assert.deepEqual(savedAnswerText(stored), expected);
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", ...stored, tools: ["a", "b"].map(toolCallId =>
    ({ toolName: "search", toolCallId, state: "output-available", input: {}, output: {} })) });
  const [loaded] = mapStoredMessagesToUI([{ id: "a", clientMessageId: null, role: "assistant", content }]).uiMessages;
  assert.deepEqual(view(loaded), expected);
});

test("commentary can precede several answer blocks in a single step, including two identical strings", () => {
  const note = text("重复", "commentary");
  const content = [note, text("重复", "final_answer"), text("！")];
  assert.equal(finalStepText(content), "重复！");
  assert.equal(finalStepText([note]), "");
  assert.equal(finalStepText([text("plain", "unknown")]), "plain");
  assert.deepEqual(view(message(step, ...content)), { earlier: "重复", body: "重复！", full: "重复\n\n重复！", sections: ["重复", "重复！"] });
  assert.deepEqual(view(message(step, note)), { earlier: "", full: "重复", body: "", sections: ["重复"] });
  assert.equal(view(message(step, text("checking"), tool("a"), step)).body, "");
  assert.equal(view(message(step, note, tool("a"), step, text("  "))).body, "");
  assert.equal(savedAnswerText({ text: "progress", steps: [{ text: "progress", calls: ["a"] }, { calls: [] }] }).body, "");
});

test("a preview, same-step tool, earlier explicit answer or broken range cannot hide existing text", () => {
  for (const reply of [
    message(step, text("one"), tool("a"), text("two")),
    message(step, text("one"), { type: "tool-search", state: "input-streaming", toolCallId: "a" }, step, text("two")),
    message(step, text("one", "final_answer"), tool("a"), step, text("two")),
    message(step, text("one"), { ...tool("a"), providerExecuted: true }, step, text("two")),
    message(step, text("one"), step, text("two")),
  ]) assert.deepEqual(view(reply), { full: "onetwo", body: "onetwo", earlier: "", sections: ["onetwo"] });
  for (const steps of [
    [{ calls: [], text: "one", phases: [{ phase: "commentary" as const, start: 0, end: 4 }] }],
    [{ calls: ["x"], text: "other" }, { calls: [], text: "two" }],
  ]) assert.deepEqual(savedAnswerText({ steps, text: "onetwo" }), { full: "onetwo", body: "onetwo", earlier: "", sections: ["onetwo"] });
});

test("only independent pieces gain paragraph breaks, including CRLF, lists and fenced blocks", () => {
  for (const [a, b] of [
    ["~~~js\r\nconst a", " = 2;\r\n~~~"],
    ["**strong", " text**"],
    ["这次先**读", "《书》**再说。"],
    ["前**「", "重点」**结束"],
    ["**成功", "！**下一步"],
    ["Math $a + ", "b$ now."],
    ["Math \\(a + ", "b\\) now."],
    ["| A | B |\n|---|---|\n", "| a | b |"],
    ["> a\n", "> b"],
    ["- a\n", "- b"],
    ["👩‍", "🔬"],
    ["e", "\u0301"],
    ["[source]", "[ref]\n\n[ref]: https://example.org"],
    ["`inline", " code`"],
    ["Title\n", "----\nAfter"],
    ["**Title**\n", "====\nAfter"],
    ["Heading", " continues\n----"],
    ["name", "@domain.org"],
    ["user", "name@domain.org"],
    ["See htt", "ps://example.org/d"],
    ["See w", "ww.example.org"],
    ["A ", "| B\n---|---\n1|2"],
    ["👩".slice(0, 1), "👩".slice(1)],
  ]) assert.deepEqual(view(message(step, text(a), tool("a"), step, text(b))), { full: a + b, body: a + b, earlier: "", sections: [a + b] });
  assert.equal(view(message(step, text("Checking.\r"), tool("read"), step, text("Done."))).full, "Checking.\r\n\nDone.");
  for (const body of ["- check\n- confirm", "~~~js\r\nlet a;\r\n~~~", "## Results", "    let a = 1;\n    let b = 2;"]) {
    const full = "Checking.\r\n\r\n" + body;
    assert.deepEqual(view(message(step, text("Checking.\r\n\r\n"), tool("c"), step, text(body))), { full, body, earlier: "Checking.", sections: ["Checking.\r\n\r\n", body] });
  }
});

test("a partial image or list marker stays with the markup the next step completes", () => {
  for (const [left, right] of [
    ["图!", "[说明](https://example.org/a.png)"],
    ["!", "[图][ref]\n\n[ref]: /image.png"],
    ["前文\n1.", " 核验\n2. 再核验"],
    ["12", "3) 核验"],
    ["-", " 项目"],
    ["+", "\t项目"],
    ["甲  ", "\n乙"],
  ]) {
    assert.deepEqual(view(message(step, text(left), tool("a"), step, text(right))).sections, [left + right]);
  }
});

test("a reference only in the final answer preserves its boundary, while a shared reference keeps the whole document", () => {
  for (const body of ["详情请见 [说明][x]\n\n[x]: https://example.org", "An answer[^n].\n\n[^n]: A note."]) {
    for (const progress of ["Checking.", "**Checking.**", "核对 `x`。"]) {
      const reply = message(step, text(progress, "commentary"), tool("a"), step, text(body, "final_answer"));
      assert.deepEqual(view(reply), { full: progress + "\n\n" + body, body, earlier: progress, sections: [progress, body] });
      assert.deepEqual(savedAnswerText({ text: progress + body, steps: stepsOfMessage(reply.parts) }), view(reply));
    }
  }
  for (const [before, after] of [
    ["See [source][x].", "Check the result.\n\n[x]: https://example.org"],
    ["See the note[^n].", "Check.\n\n[^n]: Note."],
    ["[x]: https://example.org\n\n", "Use [source][x]."],
    ["**Checking.**!", "[image][x]\n\n[x]: /image.png"],
  ]) {
    assert.deepEqual(view(message(step, text(before), tool("a"), step, text(after))).sections, [before + after]);
  }
});

test("character references and escaped punctuation survive a tool boundary", () => {
  for (const token of ["&amp;", "&#128640;", "&#x1F680;", "\\*", "\\!"]) {
    for (let i = 1; i < token.length; i++) {
      const left = "甲" + token.slice(0, i), right = token.slice(i) + "乙";
      const reply = message(step, text(left), tool("a"), step, text(right));
      assert.deepEqual(view(reply).sections, [left + right]);
      assert.equal(savedAnswerText({ text: left + right, steps: stepsOfMessage(reply.parts) }).body, left + right);
    }
  }
});

test("ordinary punctuation, numbers and completed markup still allow separate answers", () => {
  for (const [left, right] of [
    ["**进展** foo&#64;example.org", "新答案"],
    ["h&#116;tp://a.org", "## 结果"],
    ["核验成功!", " [查看报告](/report)"],
    ["步骤 1.", " 已完成"],
    ["123", ".45"],
    ["1.", "## 结论"],
    ["**进展**", "## 结论"],
    ["已完成。", "- 结果"],
    ["甲&made", "UpName;乙"],
    ["甲\\\\", "*乙*"],
    ["图!", "[尚未闭合"],
  ]) {
    const reply = message(step, text(left), tool("a"), step, text(right));
    assert.deepEqual(view(reply).sections, [left, right], left + right);
  }
});

test("applied updates alone establish a new answer, replay boundaries never count the stored approval prefix", () => {
  const parts = [text("old"), tool("first"), step, text("new and live")];
  const reply = { ...message(...parts), metadata: { steps: [{ text: "old", calls: ["first"] }] } };
  assert.equal(view(reply).body, "new and live");
  const prefix = "old".length;
  assert.equal(replayedInTail(reply, "new and live", prefix + 3), 3);
  assert.equal(replayedInTail(reply, "live", prefix + 8), 0);
  const revised = message(step, text("older"), step, text("latest"));
  const change = (textOffset: number) => ({ id: "u", text: "Revise", state: "applied" as const, started: [], textOffset });
  assert.equal(visibleAnswerText(revised, "olderlatest", [change(5)]).body, "latest");
  assert.equal(visibleAnswerText(revised, "olderlatest", [change(23)]).body, "olderlatest");
  const afterTwo = savedAnswerText({ text: "olderlatestfinal", steering: [change(5), change(11)] });
  assert.equal(afterTwo.full, "older\n\nlatest\n\nfinal");
  assert.equal(afterTwo.body, "final");
});

test("invalid instruction offsets never divide a surrogate pair in display, evaluation or copy", () => {
  const value = "a🙂b";
  const steering = [{ id: "u", text: "Revise", state: "applied" as const, started: [], textOffset: 2 }];
  const stored = { text: value, steering };
  assert.deepEqual(savedAnswerText(stored), { full: value, body: value, earlier: "", sections: [value] });
  assert.equal(savedFinalStepText(stored), value);
  const stages = replyStages(message(text(value)), value, null, steering);
  assert.deepEqual(stages.map(stage => stage.content), [[], [{ kind: "text", text: value }]]);
  assert.equal(stages[1].update?.text, "Revise");
  assert.deepEqual(stages[1].parts, [text(value)]);
});

test("a blank step before two applied instructions cannot move the end of a later draft", () => {
  for (const gap of ["   ", " \r\n\t"]) {
    const steering = [3, 6 + gap.length].map((textOffset, i) => ({
      id: String(i), text: "Revise", state: "applied" as const, started: [], textOffset,
    }));
    const reply = message(step, text("Old"), tool("a"), step, text(gap), step, text("New"), step, text("Final"));
    const all = readText(reply);
    const output = visibleAnswerText(reply, all, steering);
    assert.equal(output.sections.join(""), all);
    assert.equal(output.body, "Final");
    assert.deepEqual(savedAnswerText({ text: all, steps: stepsOfMessage(reply.parts), steering }), output);
    const stages = replyStages(reply, all, output.sections.map(text => ({ kind: "text" as const, text })), steering);
    assert.deepEqual(stages.map(stage => stage.content), ["Old", "New", "Final"].map(text => [{ kind: "text", text }]));
  }
});

test("previews and hosted calls keep the same prose boundary before and after persistence", () => {
  for (const call of [{ ...tool("hosted"), providerExecuted: true },
    { type: "tool-search", state: "input-streaming", toolCallId: "preview" } as const]) {
    const reply = message(step, text("an"), call, step, text("swer"));
    const stored = { text: readText(reply), steps: stepsOfMessage(reply.parts) };
    assert.deepEqual(savedAnswerText(stored), view(reply));
    assert.equal(savedAnswerText(stored).body, "answer");
    assert.deepEqual(stored.steps?.[0].calls, [call.toolCallId]);
  }
});

test("strict delivery still checks the last model output when presentation preserves the whole document", () => {
  const reply = message(step, text("Earlier.", "final_answer"), tool("check"), step, text("Still working.", "commentary"));
  const stored = { text: readText(reply), steps: stepsOfMessage(reply.parts) };
  assert.equal(savedAnswerText(stored).full, "Earlier.Still working.");
  assert.equal(savedFinalStepText(stored), "");
  const markup = message(step, text("**checking ", "commentary"), text("this**", "final_answer"));
  const whole = { text: readText(markup), steps: stepsOfMessage(markup.parts) };
  assert.equal(savedAnswerText(whole).body, "**checking this**");
  assert.equal(savedFinalStepText(whole), "this**");
});

test("applied instructions retain their position before later progress and a Markdown heading", () => {
  const original = "Original 👩‍🔬.";
  const instruction = { id: "update", text: "Change scope", state: "applied" as const, started: [], textOffset: original.length };
  const reply = message(step, text(original), step, text("\n\nChecking."), tool("check"), step, text("## Findings"));
  const full = readText(reply);
  const output = visibleAnswerText(reply, full, [instruction]);
  assert.equal(output.sections.join(""), full);
  const stages = replyStages(reply, full, output.sections.map(text => ({ kind: "text" as const, text })), [instruction]);
  assert.deepEqual(stages.map(stage => stage.content.map(piece => piece.kind === "text" && piece.text.trim())),
    [[original], ["Checking.", "## Findings"]]);
  assert.equal(output.body, "## Findings");
  assert.equal(savedFinalStepText({ text: original + "\n\nUpdated.", steering: [instruction] }), "Updated.");
});

test("an applied change separates the new answer from markup and trailing whitespace in the previous one", () => {
  const after = "## Updated.";
  for (const before of ["Prior.\n", "Earlier.\t", "Earlier.    ", "~~~ts\nconst before = 2", "- item\n"]) {
    const instruction = { id: "u", text: "Update.", state: "applied" as const, started: [], textOffset: before.trimEnd().length };
    const reply = message(step, text(before, "final_answer"), step, text(after, "final_answer"));
    const all = readText(reply);
    const current = visibleAnswerText(reply, all, [instruction]);
    assert.deepEqual(current.sections, [before, after]);
    assert.equal(current.body, after);
    assert.equal(current.earlier, before.trimEnd());
    const saved = { text: all, steps: stepsOfMessage(reply.parts), steering: [instruction] };
    assert.equal(savedFinalStepText(saved), after);
    assert.deepEqual(savedAnswerText(saved), current);
    const stages = replyStages(reply, all, current.sections.map(text => ({ kind: "text" as const, text })), [instruction]);
    assert.deepEqual(stages.at(-1)?.content, [{kind: "text", text: after}]);
  }
});

test("the writing marker belongs to the current nonempty streaming text, never the entire run", () => {
  const draft = { ...text("writing"), state: "streaming" as const };
  assert.ok(replyPresentation(message(draft), "streaming").writing);
  assert.ok(!replyPresentation(message(text("done")), "streaming").writing);
  assert.ok(!replyPresentation(message(draft, tool("go")), "streaming").writing);
  assert.ok(!replyPresentation(message(draft, { type: "reasoning", state: "streaming", text: "thinking" }), "streaming").writing);
  assert.ok(!replyPresentation(message(draft), "ready").writing);
  assert.ok(!replyPresentation(message({ ...draft, text: " " }), "streaming").writing);
});
