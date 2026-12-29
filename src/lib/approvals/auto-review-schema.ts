import { z } from "zod";

/**
 * What the Auto rule's review decided about a call, carried on the call's input
 * so the approval card and the execution record show it. Set by the server
 * only: any value the model supplies is removed before the review.
 */
export const autoReviewSchema = z.strictObject({ decision: z.enum(["allow", "ask"]), reason: z.string().max(600) });
export type AutoReview = z.infer<typeof autoReviewSchema>;

export type ReviewedAction =
  | { kind: "command"; command: string; cwd: string; shell?: { label: string; id: string }; workspaceRoot?: string; runInBackground?: boolean; interactive?: boolean }
  | { kind: "organize"; operation: "create" | "mkdir" | "copy" | "rename" | "move" | "delete"; cwd?: string; path: string; destination?: string; content?: string;
      entries?: { operation: string; path: string; destination?: string; directory: boolean; overwrite: boolean }[] }
  | { kind: "extension"; toolId: string; revision: number; extension: string; tool: string; arguments: unknown }
  | { kind: "image"; operation?: "create" | "edit"; prompt: string; referenceImages: string[]; aspectRatio?: string };

/** The same validated branch and summary used to prepare the chat model. */
export type ReviewHistory = {
  updates?: readonly string[];
  revision: number; requestId?: string; regenerating: boolean; summary?: string | null; covered: boolean;
};
