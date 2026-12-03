import { Send, SubmitOutcome } from "./types";

export const PROVIDER_RETRY_MS = 60_000;

export function submitOutcomeUpdate(
  outcome: SubmitOutcome,
  now: Date = new Date(),
): Partial<Send> {
  const retryAt = new Date(now.getTime() + PROVIDER_RETRY_MS);
  switch (outcome.kind) {
    case "accepted":
      return {
        state: "accepted",
        providerMessageId: outcome.providerMessageId,
        error: null,
        updatedAt: now,
      };
    case "rate_limited":
      return {
        state: "queued",
        nextAttemptAt: retryAt,
        error: `Provider status ${outcome.status}`,
        updatedAt: now,
      };
    case "refused_truck":
    case "refused_scope":
    case "rejected_message":
      return {
        state: "rejected",
        nextAttemptAt: retryAt,
        error: `Provider status ${outcome.status}`,
        updatedAt: now,
      };
    case "unknown":
      switch (outcome.reason) {
        case "unexpected_response":
          return {
            state: "unknown",
            providerMessageId: outcome.providerMessageId,
            error: "Unexpected provider response",
            updatedAt: now,
          };
        case "provider_status":
          return {
            state: "unknown",
            nextAttemptAt: retryAt,
            error: `Provider status ${String(outcome.status)}`,
            updatedAt: now,
          };
        case "uncertain":
          return {
            state: "unknown",
            error: "Acceptance uncertain; automatic retry disabled",
            updatedAt: now,
          };
      }
  }
}
