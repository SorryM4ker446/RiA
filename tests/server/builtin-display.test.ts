import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantText, DEFAULT_ASSISTANTS } from "@/lib/assistants/defaults";
import { messageInvocationSchema } from "@/lib/chat/invocation-schema";
import { pluginCatalog } from "@/lib/plugins/catalog";
import { pluginText, skillText } from "@/lib/plugins/display";
import { parsePlugin } from "@/lib/plugins/schema";
import { toolText } from "@/tools/display";
import { builtinSpecs } from "@/tools/specs";

test("every built-in tool can be displayed from its id even when the historical call has no title", () => {
  for (const [id, spec] of Object.entries(builtinSpecs)) {
    const fields = { displayName: spec.displayName, description: spec.description, hint: spec.surface.user?.hint };
    for (const field of ["displayName", "description", "hint"] as const) {
      if (fields[field] === undefined) continue;
      assert.equal(toolText(id, field, "", "zh-CN"), fields[field], id);
      const english = toolText(id, field, "", "en-US");
      assert.ok(english, `${id}.${field}`);
      assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
    }
  }
  const saved = messageInvocationSchema.parse({ tool: { id: "saveMemory", label: "保存记忆" } });
  assert.equal(toolText(saved.tool!.id, "displayName", saved.tool!.label, "en-US"), "Save knowledge entry");
  assert.deepEqual(saved.tool, { id: "saveMemory", label: "保存记忆" });
  assert.equal(toolText("ext_removed", "displayName", "知识检索", "en-US"), "知识检索");
  assert.equal(toolText("readLocalFile", "displayName", "", "en-US"), "Read file");
});

test("template fields follow their own defaults independently of revisions and unrelated interface labels", () => {
  const original = DEFAULT_ASSISTANTS.find(item => item.id === "builtin_writing")!;
  const { id, config } = original;
  const english = assistantText(id, config, "en-US");
  assert.equal(english.name, "Writing assistant");
  assert.match(english.description, /^Draft, revise/);
  assert.deepEqual(assistantText(id, { ...config, name: "代码助理" }, "en-US"), { ...english, name: "代码助理" });
  assert.deepEqual(assistantText(id, { ...config, description: "设置" }, "en-US"), { ...english, description: "设置" });
  assert.equal(assistantText(id, { ...config, name: "Writing assistant" }, "zh-CN").name, "Writing assistant");
  assert.equal(assistantText("custom", config, "en-US").name, "写作助理");
  assert.equal(assistantText(id, config, "zh-CN").name, "写作助理");
});

test("bundled plugin copy is scoped to the exact package and skill, while imported and old labels stay intact", () => {
  for (const item of pluginCatalog) {
    const { manifest } = item;
    const text = pluginText(item, pluginCatalog, "en-US")!;
    const skill = manifest.skills[0];
    const identity = { packageId: manifest.id, skillId: skill.id };
    assert.equal(pluginText(item, pluginCatalog, "zh-CN")!.name, manifest.name);
    assert.notEqual(text.name, manifest.name);
    assert.equal(skillText({ ...identity, bundled: true }, "en-US")!.skillName, text.skillName);
    assert.equal(skillText({ ...identity, skillId: "custom", bundled: true }, "en-US"), null);
    const legacy = messageInvocationSchema.parse({ skills: [{ ...identity, label: skill.name }] });
    assert.equal(skillText(legacy.skills![0], "en-US"), null);
    const imported = parsePlugin({ ...manifest, description: "设置" });
    assert.equal(pluginText(imported, pluginCatalog, "en-US"), null);
    assert.deepEqual(parsePlugin(manifest), item);
  }
});

test("credential help follows the interface only for the original bundled connection", () => {
  const item = pluginCatalog.find(entry => entry.manifest.id === "ria.context7")!;
  const connection = item.manifest.connections[0];
  const field = connection.credentials[0];
  const original = { ...field };
  const help = pluginText(item, pluginCatalog, "en-US")!.credential!;
  assert.equal(help.connection, connection.id);
  assert.equal(help.key, field.key);
  assert.match(help.description, /^Optional: enter Bearer/);
  assert.equal(pluginText(item, pluginCatalog, "zh-CN")!.credential!.description, original.description);
  assert.deepEqual(field, original);

  const imported = parsePlugin({
    ...item.manifest, connections: [{ ...connection, credentials: [{ ...field, description: "本地说明" }] }],
  });
  assert.equal(pluginText(imported, pluginCatalog, "en-US"), null);
  assert.equal(imported.manifest.connections[0].credentials[0].description, "本地说明");
});
