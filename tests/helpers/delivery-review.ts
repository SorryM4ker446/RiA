import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const reviewFile = (directory: string, attemptId: string) => join(directory, digest(attemptId) + ".json");

/** Only an explicitly selected local directory may contain a synthetic answer. */
export function saveChoiceReview(directory: string, attemptId: string, answer: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = reviewFile(directory, attemptId);
  const record = { attemptId, asksForChoice: null, answer, answerHash: digest(answer) };
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return { file, answerHash: record.answerHash };
}

export function readChoiceReview(directory: string, attemptId: string, answerHash: string): boolean | undefined {
  const file = reviewFile(directory, attemptId);
  if (!existsSync(file)) return;
  let record;
  try { record = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error(`Cannot read the local review for ${attemptId}`); }
  if (record?.attemptId !== attemptId || typeof record.answer !== "string" ||
    record.answerHash !== answerHash || digest(record.answer) !== answerHash ||
    (record.asksForChoice !== null && typeof record.asksForChoice !== "boolean")) {
    throw new Error(`Invalid local review for ${attemptId}. Change only asksForChoice.`);
  }
  return record.asksForChoice ?? undefined;
}
