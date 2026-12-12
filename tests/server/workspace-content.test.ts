import { test } from "node:test";
import assert from "node:assert/strict";
import iconv from "iconv-lite";
import { decodeProjectText, encodeProjectText } from "@/lib/project-files/text";
import { readCells, replaceCells } from "@/lib/project-files/notebook";
import { repetitionAdvice } from "@/lib/chat/repeated-tools";

test("ambiguous encodings require a hint, BOM-less edits preserve byte order and legacy text cannot be silently substituted", () => {
  for (const encoding of ["utf-16le", "utf-16be", "gbk", "shift_jis", "windows-1252"] as const) {
    const original = encoding === "windows-1252" ? "café\r\n" : "text1234 日本\r\n";
    const bytes = iconv.encode(original, encoding, { addBOM: false });
    const file = decodeProjectText(bytes, encoding.startsWith("utf") ? undefined : encoding);
    assert.equal(file.bom,false);
    assert.equal(file.encoding,encoding);
    assert.deepEqual(encodeProjectText(file),bytes);
    assert.deepEqual(encodeProjectText({ ...file,text:"edited\n" }),iconv.encode("edited\r\n",encoding,{addBOM:false}));
    if (!encoding.startsWith("utf")) assert.throws(() => encodeProjectText({ ...file, text:"🌻" }));
  }
  assert.throws(() => decodeProjectText(Buffer.from([255,254,65,0]),"utf-16be"));
  assert.throws(() => decodeProjectText(Buffer.from([0,1,0,2,0,3,0,4])));
});

test("Jupyter source edits preserve large integers, outputs, attachments and untargeted cell bytes", () => {
  const text = '{"nbformat":4, "metadata":{"integer":1234567890123456789}, "cells":[{"cell_type":"code","source":["a\\n","b"],"outputs":[{"data":123}]},{"cell_type":"markdown","attachments":{},"source":"abc"}]}';
  const first = readCells("a.ipynb",text,{ startCell:1,count:1 });
  assert.equal(first.nextCell,2);
  assert.deepEqual(first.cells,[{ cell:1,type:"code",source:"a\nb",savedOutputs:1 }]);
  const edits = [{cell:1,source:"test\n2"}];
  const next = replaceCells("a.ipynb",text,edits);
  assert.equal(next.text,text.replace('["a\\n","b"]','["test\\n","2"]'));
  assert.throws(() => replaceCells("a.ipynb",text,edits.concat(edits)));
  assert.throws(() => replaceCells("a.ipynb",text,[...edits,{cell:3,source:"new"}]));
  assert.throws(() => replaceCells("a.ipynb",text.replace('"source":"abc"', '"source":"","source":"abc"'),[{cell:2,source:"x"}]));
});

test("repeated tool detection tracks cycles, ignores call IDs, and resets on changed results or polling", () => {
  const steps = Array.from({length:8},(_,i)=>({toolCalls:[{toolName:"readProjectFile", input:{ path:i%2 }, toolCallId:String(i)}],
    toolResults:[{toolCallId:String(i),output:{hash:"a"}}]}));
  assert.equal(repetitionAdvice(steps.slice(0,5)).messages.length,0);
  assert.equal(repetitionAdvice(steps.slice(0,6)).messages.length,1);
  assert.equal(repetitionAdvice(steps.slice(0,6)).stop,false);
  assert.equal(repetitionAdvice(steps).stop,true);
  steps[7].toolResults[0].output.hash = "b";
  assert.equal(repetitionAdvice(steps).messages.length,0);
  steps[7].toolResults[0].output.hash = "a";
  steps[7].toolCalls[0].toolName = "checkSubagents";
  assert.equal(repetitionAdvice(steps).messages.length,0);
});

test("an edit cannot introduce a byte order signature into an unmarked file", () => {
  const legacy = decodeProjectText(Buffer.from("abc"),"windows-1252");
  assert.throws(() => encodeProjectText({ ...legacy,text:"ÿþabc" }));
  for (const encoding of ["utf-16le","utf-16be"] as const) {
    assert.throws(() => encodeProjectText({ ...legacy,encoding,text:"\ufeffabc" }));
    assert.throws(() => encodeProjectText({ ...legacy,encoding,text:"\ufffeabc" }));
  }
});
