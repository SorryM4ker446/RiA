import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeConfiguredTerminalEnvironment } from "@/lib/terminal/environment";

test("Windows terminal discovery appends configured paths without rewriting the caller's PATH", () => {
  const path = String.raw`C:\Tools;"\\buildshare\Tools With Spaces";C:\Windows\System32;.\project-tools;D:`;
  const launch = { Path: path };
  assert.equal(mergeConfiguredTerminalEnvironment(launch, {}).search.join(";"), path);

  const { search } = mergeConfiguredTerminalEnvironment(launch, {
    PATH: {
      machine: { value: "c:\\tools;C:\\SDK;D:\\", expandable: false },
      user: { value: String.raw`c:\sdk\;C:\User Tools`, expandable: false },
    },
  });
  assert.equal(search.join(";"), `${path};${String.raw`C:\SDK;D:\;C:\User Tools`}`);
});

test("quoted launch entries do not hide the valid Windows setting or claim its lookup", () => {
  const bin = "D:\\Tool Kits\\bin";
  const quoted = '"' + bin + '"';
  const configured = { PATH: { user: null, machine: { value: bin, expandable: false } } };
  const inherited = mergeConfiguredTerminalEnvironment({ PATH: quoted }, {});
  assert.deepEqual(inherited.search, [quoted]);
  assert.equal(inherited.pathSource(bin), "unknown");
  const merged = mergeConfiguredTerminalEnvironment({ PATH: quoted }, configured);
  assert.deepEqual(merged.search, [quoted, bin]);
  assert.equal(merged.pathSource(bin), "machine");
  const both = mergeConfiguredTerminalEnvironment({ PATH: quoted + ";" + bin }, configured);
  assert.deepEqual(both.search, [quoted, bin]);
  assert.equal(both.pathSource(bin), "launch");
});
