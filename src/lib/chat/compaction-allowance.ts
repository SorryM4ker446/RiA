/** One turn shares this allowance across the main answer and its delegates. */
export type CompactionAllowance = { remaining: number; exhausted: boolean };
export const createCompactionAllowance = (calls: number): CompactionAllowance => ({ remaining: calls, exhausted: false });

/** Claim after fitting the input. Other writers may have spent calls during
 * preparation. A speculative handoff must leave the receiving model a call. */
export function takeCompactionCall(allowance: CompactionAllowance | undefined, mode: "summary" | "before-downshift" = "summary") {
  if (mode === "before-downshift" && (!allowance || allowance.remaining < 2)) return false;
  if (!allowance) return true;
  if (allowance.remaining <= 0) {
    allowance.exhausted = true;
    return false;
  }
  allowance.remaining--;
  return true;
}
