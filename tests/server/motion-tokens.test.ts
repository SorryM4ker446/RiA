import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { checkMotion } from "../../scripts/check-motion.mjs";

test("every animation and transition timing comes from the motion tokens", () => {
  // The script exits non-zero and lists the offenders when one does not.
  const output = execFileSync(process.execPath, ["scripts/check-motion.mjs"], { encoding: "utf8" });
  assert.match(output, /All motion timings use the tokens/);
});

test("motion checks read every property in a multiline transition", () => {
  const findings = checkMotion("panel.css", `.panel {
    transition:
      transform var(--dur-base) var(--ease-out),
      opacity 200ms cubic-bezier(.2, 0, 0, 1),
      color var(--dur-fast);
  }`);
  assert.equal(findings.length, 3);
  assert.match(findings[0], /:2  time /);
  assert.match(findings[1], /:2  easing /);
  assert.match(findings[2], /:2  no easing  color/);
});

test("Web Animations checks restrict literal timings to the options argument", () => {
  const findings = checkMotion("panel.tsx", `const request = { duration: 220 };
    node.animate([{ opacity: 0 }, { opacity: 1 }],
      { duration: 220, easing: "ease" });
    node.animate(frames, 240);
    node.animate(frames, { duration: motionDurationMs("--dur-base"), easing });
    // node.animate(frames, { delay: 250 });
  `);
  assert.equal(findings.length, 3);
  assert.match(findings[0], /:3  animate\(\)  duration: 220/);
  assert.match(findings[1], /:3  animate\(\)  easing: "ease"/);
  assert.match(findings[2], /:4  animate\(\)  240/);
});

test("type assertions and parentheses do not hide animation timings", () => {
  const findings = checkMotion("panel.ts", `node.animate(frames, { duration: 220 } as const);
    node.animate(frames, ({ delay: (120 as number), endDelay: 100 * count } satisfies KeyframeAnimationOptions));`);
  assert.equal(findings.length, 3);
  assert.match(findings[0], /duration: 220/);
  assert.match(findings[1], /delay: \(120 as number\)/);
  assert.match(findings[2], /endDelay: 100 \* count/);
});
