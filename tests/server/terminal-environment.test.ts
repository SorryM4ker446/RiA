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
