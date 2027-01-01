import { createHash } from "node:crypto";
import type { UIMessage } from "ai";
import { credentialRevision } from "./catalog-snapshot";
import type { ProviderId } from "./preferences-schema";
import { matchesReplayCredential, readReasoningReplay, readTextPhase, withoutReasoningReplay } from "./reasoning-replay";

/** Bind each response separately so the account revision stays out of history. */
export function replayTag(revision: string | null | undefined, responseId: string) {
  return revision ? createHash("sha256").update(revision).update(responseId).digest("base64url") : undefined;
}

/** Discard unusable private history before sizing the window. Check each
 * origin independently so an eligible fallback can still use its own items. */
export function replayForCurrentCredentials(messages: UIMessage[]): UIMessage[] {
  const revisions = new Map<ProviderId, string | null>();
  const currentTag = (id: string, provider: ProviderId) => {
    if (!revisions.has(provider)) revisions.set(provider, credentialRevision(provider));
    return replayTag(revisions.get(provider), id);
  };
  return messages.map(message => {
    if (message.role !== "assistant") return message;
    const parts = message.parts.flatMap((part): UIMessage["parts"] => {
      if (part.type === "reasoning") {
        const replay = readReasoningReplay(part.providerMetadata);
        return replay && matchesReplayCredential(replay, currentTag) ? [part] : [];
      }
      if (part.type === "text") {
        const phase = readTextPhase(part.providerMetadata);
        if (phase && !matchesReplayCredential(phase, currentTag)) {
          return [{ ...part, providerMetadata: withoutReasoningReplay(part.providerMetadata) }];
        }
      }
      if ("callProviderMetadata" in part && part.callProviderMetadata) {
        const replay = readReasoningReplay(part.callProviderMetadata, "tool-call");
        if (replay && !matchesReplayCredential(replay, currentTag)) {
          return [{ ...part, callProviderMetadata: withoutReasoningReplay(part.callProviderMetadata) }];
        }
      }
      return [part];
    });
    return { ...message, parts };
  });
}
