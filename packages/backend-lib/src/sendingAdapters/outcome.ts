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

export interface AttemptOutcome {
  state: "accepted" | "refused" | "rejected" | "unknown";
  failoverClass: SubmitOutcome["kind"];
  providerStatus: number | null;
  providerCode: string | null;
  providerMessageId: string | null;
  release: boolean;
  requeue: boolean;
}

// attempt ledger mapping
export function attemptOutcome(outcome: SubmitOutcome): AttemptOutcome {
  const base = {
    failoverClass: outcome.kind,
    providerCode: null,
    providerMessageId: null,
    release: false,
    requeue: false,
  };
  switch (outcome.kind) {
    case "accepted":
      return {
        ...base,
        state: "accepted",
        providerStatus: 202,
        providerMessageId: outcome.providerMessageId,
      };
    case "rate_limited":
      return {
        ...base,
        state: "refused",
        providerStatus: outcome.status,
        requeue: true,
      };
    case "refused_truck":
    case "refused_scope":
      return {
        ...base,
        state: "refused",
        providerStatus: outcome.status,
        release: true,
      };
    case "rejected_message":
      return { ...base, state: "rejected", providerStatus: outcome.status };
    case "unknown":
      return {
        ...base,
        state: "unknown",
        providerCode: outcome.reason,
        providerStatus:
          outcome.reason === "provider_status" ? outcome.status ?? null : null,
        providerMessageId:
          outcome.reason === "unexpected_response"
            ? outcome.providerMessageId
            : null,
      };
  }
}
