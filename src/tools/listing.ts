import type { FlexibleSchema } from "ai";

/** Discovery needs the published description and schema, without execution or approval hooks. */
export type ToolListing<Input = unknown> = {
  id: string;
  displayName: string;
  /** Interface copy, rendered under the tool picker. Stays in the UI language. */
  description: string;
  /**
   * Model-facing description, English by design.
   *
   * This is the only text the chat model gets for choosing between tools, so
   * it carries the whole decision: what the tool does, and when not to reach
   * for it. Keep the "do not use when" clause explicit — without a separate
   * intent classifier, the description is the only brake against firing a
   * tool on an ordinary question.
   *
   * Reply language is decided separately by the system prompt, which tells the
   * model to match the language the user wrote in.
   */
  modelDescription: string;
  modelInputSchema?: FlexibleSchema<Input>;
  extensionId?: string;
  /** An extension tool sent in full even when extension tools are loaded on demand. */
  alwaysLoad?: boolean;
};
