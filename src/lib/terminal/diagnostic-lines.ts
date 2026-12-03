/** Selects lines worth inspecting, including ones that may quote another run. */
export function isTerminalDiagnosticLine(line: string): boolean {
  const cue = /\b(?:errors?|exception|traceback|fail(?:ed|ures?)?|assertionerror|panic|segmentation fault)\b|\b\d+\s+(?:passed|skipped|tests?)\b|\b(?:tests?|test suites?):|(?:^|\s)(?:#|ℹ)\s+(?:pass|skip(?:ped)?)\s+\d+|\bBUILD SUCCESS(?:FUL)?\b|[✖✔✓]|错误|失败/i;
  return cue.test(line) || (line.includes("测试") && line.includes("通过"));
}
