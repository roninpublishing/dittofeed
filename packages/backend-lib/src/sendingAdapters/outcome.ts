import type { BreakerSettings } from "../routing/breaker";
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
    case "refused_truck":
    case "refused_scope":
      return {
        state: "queued",
        nextAttemptAt: now,
        error: `Provider status ${outcome.status}`,
        updatedAt: now,
      };
    case "rejected_message":
      return outcome.suppressed?.length
        ? {
            state: "suppressed",
            error: "Recipient suppressed by provider",
            updatedAt: now,
          }
        : {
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
        case "in_flight":
          return {
            state: "unknown",
            error: "Provider is still processing the request",
            updatedAt: now,
          };
        case "idempotency_conflict":
          return {
            state: "unknown",
            error: "Idempotency key conflict; reconciliation required",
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
  deferUntil: Date | null;
}

// attempt ledger mapping
export function attemptOutcome(
  outcome: SubmitOutcome,
  now: Date,
  settings: BreakerSettings,
): AttemptOutcome {
  const base = {
    failoverClass: outcome.kind,
    providerCode: null,
    providerMessageId: null,
    release: false,
    requeue: false,
    deferUntil: null,
  };
  switch (outcome.kind) {
    case "accepted":
      return {
        ...base,
        state: "accepted",
        providerStatus: 202,
        providerCode: outcome.sandbox ? "sandbox" : null,
        providerMessageId: outcome.providerMessageId,
      };
    case "rate_limited":
      return {
        ...base,
        state: "refused",
        providerStatus: outcome.status,
        providerCode: outcome.code ?? null,
        requeue: true,
        deferUntil:
          outcome.until ??
          new Date(now.getTime() + settings.shortDeferSeconds * 1000),
      };
    case "refused_truck":
    case "refused_scope":
      return {
        ...base,
        state: "refused",
        providerStatus: outcome.status,
        providerCode: outcome.code ?? null,
        // 429 budget kept
        release: outcome.status !== 429,
        requeue: true,
        deferUntil:
          outcome.until ??
          new Date(now.getTime() + settings.refusalDeferSeconds * 1000),
      };
    case "rejected_message":
      return {
        ...base,
        state: "rejected",
        providerStatus: outcome.status,
        providerCode: outcome.code ?? null,
        release: true,
      };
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
