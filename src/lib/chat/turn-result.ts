/** What the available evidence establishes about the user's request. */
export type Completion = {
  delivery: "reported" | "unverified" | "blocked" | "incomplete" | "waiting_approval" | "stopped";
  reason?: string;
  offeredTools?: string[];
  /** Receipt gaps that cannot be reconstructed from the saved tool parts on approval. */
  missingEvidence?: true;
  /** Delivered background reports can be consumed before an approval resumes. */
  heldActions?: true;
};

/** The operation can settle successfully with work still unverified. */
export type TurnResult = {
  outcome: "succeeded" | "failed" | "waiting_approval" | "stopped";
  errorCode?: string;
  completion?: Completion;
};

export type TurnExecution = { response: Response; result: Promise<TurnResult> };
