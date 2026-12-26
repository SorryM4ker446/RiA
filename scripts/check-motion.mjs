// Lists every animation or transition timing that is not one of the motion
// tokens defined on :root in src/app/styles/motion.css (--dur-*, --ease-*,
// --stagger-*, --delay-*). Exits non-zero when any is found, so a new hard-coded 200ms or
// ease-out shows up in review instead of drifting the app's rhythm.
//
//   node scripts/check-motion.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import postcss from "postcss";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));

// A literal time or easing inside a motion declaration. Token definitions on
// :root are the one place literals belong; 0s/0ms switches motion off.
const motionProperty = /^(?:-\w+-)?(transition|animation)(-duration|-delay|-timing-function)?$/;
const literalTime = /(?<![\w-])(?!0m?s\b)\d*\.?\d+m?s\b/;
const literalEasing = /cubic-bezier\(|steps\(|(?<![\w-])(ease|ease-in|ease-out|ease-in-out|linear)(?![\w-])/;
// Tailwind classes that set a duration, delay or easing without a token.
const utility = /(?<![\w[-])(duration|delay)-(\d+|\[\d*\.?\d+m?s\])(?![\w-])|(?<![\w[-])ease-(in|out|in-out|linear)(?![\w-])/;
// Inline style or Web Animations timings written as literals.
const inlineTiming = /\b(transition|animation)\w*\s*[:=]\s*[`"'][^`"']*\d+m?s/;

// Inspect the options argument, even when the keyframes span several lines.
// A duration on an unrelated object or a number in a keyframe is not a timing.
function checkAnimations(file, source, report) {
  if (!/\.animate\s*\(/.test(source)) return;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function unwrap(value) {
    while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)
      || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value))) {
      value = value.expression;
    }
    return value;
  }
  const startsWithNumber = value => /^[+-]?(?:\d|\.\d)/.test(value.getText(tree));
  function check(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "animate") {
      const options = unwrap(node.arguments[1]);
      if (options && startsWithNumber(options)) reportNode(options);
      if (options && ts.isObjectLiteralExpression(options)) {
        for (const prop of options.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const name = prop.name.text;
          const value = unwrap(prop.initializer);
          if (["duration", "delay", "endDelay"].includes(name) && startsWithNumber(value)) reportNode(prop);
          if (name === "easing" && ts.isStringLiteralLike(value)) reportNode(prop);
        }
      }
    }
    ts.forEachChild(node, check);
  }
  function reportNode(node) {
    report(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, node.getText(tree), "animate()");
  }
  check(tree);
}

export function checkMotion(file, source) {
  const findings = [];
  const report = (line, text, why) => findings.push(`${relative(root, file).replaceAll("\\", "/")}:${line}  ${why}  ${text.trim().slice(0, 140)}`);
  // A file may opt out with a stated reason, for choreography timed as a whole.
  if (/motion-exempt: \S/.test(source)) return findings;
  if (file.endsWith(".css")) {
    // A single transition may span several lines and include commas in functions.
    postcss.parse(source, { from: file }).walkDecls(motionProperty, declaration => {
      const { prop, value } = declaration;
      const line = declaration.source.start.line;
      const literals = value.replace(/var\([^)]*\)/g, "");
      if (literalTime.test(literals)) report(line, declaration.toString(), "time");
      if (literalEasing.test(literals.replace(/allow-discrete/g, ""))) report(line, declaration.toString(), "easing");
      // Shorthands default to the browser's ease. Discrete properties need no curve.
      if (!/\b(transition|animation)$/.test(prop)) return;
      for (const item of postcss.list.comma(value)) {
        if (/var\(--dur-/.test(item) && !/var\(--ease-/.test(item) && !/allow-discrete/.test(item)) report(line, item, "no easing");
      }
    });
    return findings;
  }
  checkAnimations(file, source, report);
  source.split(/\r?\n/).forEach((text, index) => {
    const line = index + 1;
    if (utility.test(text)) report(line, text, "utility");
    if (inlineTiming.test(text)) report(line, text, "inline");
  });
  return findings;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = [];
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(css|tsx?)$/.test(entry.name)) files.push(path);
    }
  }
  walk(join(root, "src"));
  files.push(join(root, "tailwind.config.ts"));
  const findings = files.flatMap(file => checkMotion(file, readFileSync(file, "utf8")));
  if (findings.length) {
    console.log(`${findings.length} motion timing(s) outside the tokens:\n${findings.join("\n")}`);
    process.exitCode = 1;
  } else console.log("All motion timings use the tokens.");
}
