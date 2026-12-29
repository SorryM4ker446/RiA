import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogGroups, checkCatalog, compareCatalogSnapshot } from "../../scripts/check-model-catalog.mjs";
import { catalogRows } from "@/lib/models/catalog-snapshot";
import { openRouterProvider } from "@/lib/models/providers/openrouter";

test("curated model defaults remain explicit and catalog identifiers stay valid", () => {
  assert.deepEqual(catalogGroups.map(group => group.mode), ["chat", "image"]);
  assert.doesNotThrow(() => checkCatalog());
  assert.doesNotThrow(() => checkCatalog(catalogGroups.map((group) => ({ ...group, models: [...group.models].reverse() }))));
  assert.throws(() => checkCatalog([{ ...catalogGroups[0], defaultId: "missing/model" }]), /default/);
  assert.throws(() => checkCatalog([{ ...catalogGroups[0], models: [catalogGroups[0].models[0], catalogGroups[0].models[0]] }]), /Duplicate/);
  const group = catalogGroups[0];
  for (const id of ["sample/model+variant", "_bad/model", "author/.bad"]) {
    const run = () => checkCatalog([{ ...group, defaultId: id, models: [{ ...group.models[0], id }] }]);
    if (openRouterProvider.isTrustedModelId(id)) assert.doesNotThrow(run);
    else assert.throws(run);
  }
});

test("model snapshot comparisons flag removals and modality changes without updating the catalog", () => {
  const snapshot = { data: catalogGroups.flatMap((group) => group.models.map((model) => ({
    id: model.id, architecture: { input_modalities: model.supportsImageInput ? ["text", "image"] : ["text"], output_modalities: [group.output] },
  }))) };
  assert.deepEqual(compareCatalogSnapshot(snapshot), []);
  snapshot.data[0].architecture.input_modalities.push("video");
  assert.deepEqual(compareCatalogSnapshot(snapshot), []);
  snapshot.data[0].architecture.output_modalities.push("video");
  assert.deepEqual(compareCatalogSnapshot(snapshot).map(issue => issue.reason), ["output-capability-changed"]);
  snapshot.data.shift();
  snapshot.data[0].architecture.input_modalities = ["image"];
  snapshot.data[1].architecture.output_modalities = [];
  delete snapshot.data[2].architecture;
  const issues = compareCatalogSnapshot(snapshot);
  assert.deepEqual(issues.map((issue) => issue.reason), ["missing-from-snapshot", "image-input-capability-changed", "output-capability-changed", "capabilities-unavailable"]);
  assert.throws(() => compareCatalogSnapshot({ data: "invalid" }));
  assert.doesNotThrow(() => checkCatalog());
});

test("snapshot comparisons respect conflicting chat outputs regardless of row order", () => {
  const group = catalogGroups[0];
  const model = group.models[0];
  const groups = [{ ...group, models: [model] }];
  const row = (...outputs: string[]) => ({ id: model.id, architecture: {
    input_modalities: model.supportsImageInput ? ["image"] : ["text"], output_modalities: outputs,
  } });
  for (const data of [[row("text", "VIDEO"), row("text")], [row("text"), row("video")]]) {
    assert.deepEqual(compareCatalogSnapshot({ data }, groups).map(issue => issue.reason), ["output-capability-changed"]);
  }
  for (const data of [[row("text", "image"), row("TEXT")], [row("text"), row("image")]]) {
    assert.deepEqual(compareCatalogSnapshot({ data }, groups), []);
  }
  const zero = { top_provider: { max_completion_tokens: 0 } };
  const conflict = { ...row("text"), ...zero, output_modalities: [{ type: "VIDEO" }] };
  for (const data of [[row("text"), conflict], [conflict, row("text")]]) {
    assert.deepEqual(compareCatalogSnapshot({ data }, groups).map(issue => issue.reason), ["output-capability-changed"]);
  }
  assert.deepEqual(compareCatalogSnapshot({ data: [{ ...row("image"), ...zero }, row("text")] }, groups), []);
});

test("the snapshot checker, chat catalog and cached rows agree on all declared modalities", async t => {
  const architecture = { input_modalities: ["text", "image"], output_modalities: ["text"] };
  const data = [
    { id: "sample/typed", architecture: null, input_modalities: [{ type: " Image " }], output_modalities: [{ type: "TEXT" }] },
    { id: "sample/legacy", architecture: { modality: "text+image+video->text" } },
    { id: "sample/mixed", architecture, output_modalities: [{ type: "text" }, { type: "video" }] },
    { id: "sample/shorthand", architecture: { ...architecture, modality: "text+image->text+image" } },
    { id: "sample/disputed", architecture, input_modalities: [{ type: "text" }] },
    { id: "sample/zero", architecture, top_provider: { max_completion_tokens: 0 } },
  ];
  const models = data.map(({ id }) => ({ id, supportsImageInput: true }));
  const issues = compareCatalogSnapshot({ data }, [{ mode: "chat", models }]);
  assert.deepEqual(issues.map(({ id, reason }) => [id, reason]), [
    ["sample/mixed", "output-capability-changed"],
    ["sample/shorthand", "output-capability-changed"],
    ["sample/disputed", "image-input-capability-changed"],
    ["sample/zero", "output-capability-changed"],
  ]);
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  const result = await openRouterProvider.fetchCatalog("chat", new AbortController().signal);
  const cached = catalogRows({ providerId: "openrouter", mode: "chat", models: result.models }, new Set());
  for (const rows of [result.models, cached]) {
    assert.deepEqual(rows.map(row => [row.modelId, row.supportsImageInput]), [
      ["sample/typed", true], ["sample/legacy", true], ["sample/disputed", false],
    ]);
  }
});

test("older and partial snapshots keep missing declarations distinct from incompatible outputs", () => {
  const id = "sample/image";
  const groups = [{ mode: "image", models: [{ id, supportsImageInput: false }] }];
  const valid = { id, input_modalities: ["text"], output_modalities: [{ type: "image" }] };
  for (const row of [
    { id }, { id, architecture: null }, { id, architecture: { output_modalities: ["image"] } },
    { id, input_modalities: ["text"] }, { ...valid, output_modalities: [{ type: 3 }] },
  ]) {
    assert.deepEqual(compareCatalogSnapshot({ data: [row] }, groups), [{ mode: "image", id, reason: "capabilities-unavailable" }]);
  }
  assert.deepEqual(compareCatalogSnapshot({ data: [null, { id }, valid] }, groups), []);
  for (const row of [{ ...valid, top_provider: { max_completion_tokens: 0 } }, { ...valid, architecture: { modality: "text->text" } }]) {
    assert.deepEqual(compareCatalogSnapshot({ data: [row] }, groups), [{ mode: "image", id, reason: "output-capability-changed" }]);
  }
});
