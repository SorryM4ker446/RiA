import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

test("document workers only resolve their own readers and keep missing dependency paths private", async t => {
  const modules = process.getBuiltinModule("module");
  const createRequire = modules.createRequire;
  const manifest = join(process.cwd(), "package.json");
  let missing = "pdfjs-dist";
  t.mock.method(modules, "createRequire", (filename: string | URL) => {
    const loader = createRequire(filename);
    if (filename === manifest) {
      const resolve = loader.resolve;
      t.mock.method(loader, "resolve", (id: string) => {
        if (id === missing || id.startsWith(missing + "/")) throw new Error("private component path");
        return resolve(id);
      });
    }
    return loader;
  });
  const { parseDocument } = await import("@/lib/documents/parser");
  const { textPdf } = await import("../helpers/document-fixtures");
  const failure = (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error);
    assert.equal(error.code, "INTERNAL_ERROR");
    assert.doesNotMatch(error.message, /private component path/);
    return true;
  };
  await assert.rejects(parseDocument(textPdf(), "pdf"), failure);
  assert.equal((await parseDocument(Buffer.from("notes"), "txt"))[0].text, "notes");
  missing = "jszip";
  await assert.rejects(parseDocument(Buffer.from("PK"), "docx"), failure);
  assert.match((await parseDocument(textPdf(), "pdf"))[0].text, /Aurora/);
});
