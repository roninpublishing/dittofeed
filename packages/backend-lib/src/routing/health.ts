import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { db } from "../db";
import {
  publisherSendgridAccount,
  sendingConnection,
  sendingTruckHealth,
  TruckReadiness,
  TruckScopeKind,
} from "../db/publisherSchema";
import logger from "../logger";
// eslint-disable-next-line import/no-cycle
import { sendingAdapterFor } from "../sendingAdapters/registry";
import { SubmitOutcome, Tx } from "../sendingAdapters/types";
import {
  applyFault,
  applyProbeRelease,
  applyProbeUnknown,
  applySuccess,
  BreakerSettings,
  Fault,
  HealthPatch,
  HealthRow,
  PROBE_HOLD_MS,
} from "./breaker";

export interface ScopeRef {
  kind: TruckScopeKind;
  key: string;
}

export const ACCOUNT_SCOPE: ScopeRef = { kind: "account", key: "" };

export function domainScope(domain: string): ScopeRef {
  return {
    kind: "domain",
    key: domain.trim().toLowerCase().replace(/\.$/, ""),
  };
}

export function healthKey(accountId: string, scope: ScopeRef): string {
  return `${accountId}|${scope.kind}|${scope.key}`;
}

type Reader = Pick<Tx, "select">;

// health snapshot read
export async function loadHealth(
  reader: Reader,
  accountIds: readonly string[],
  domain: string | null,
): Promise<Map<string, HealthRow>> {
  const rows = new Map<string, HealthRow>();
  if (!accountIds.length) return rows;
  const found = await reader
    .select()
    .from(sendingTruckHealth)
    .where(
      and(
        inArray(sendingTruckHealth.accountId, [...accountIds]),
        or(
          eq(sendingTruckHealth.scopeKind, "account"),
          domain
            ? and(
                eq(sendingTruckHealth.scopeKind, "domain"),
                eq(sendingTruckHealth.scopeKey, domain.trim().toLowerCase()),
              )
            : undefined,
        ),
      ),
    );
  for (const row of found)
    rows.set(
      healthKey(row.accountId, { kind: row.scopeKind, key: row.scopeKey }),
      row,
    );
  return rows;
}

async function lockRow(
  tx: Tx,
  accountId: string,
  scope: ScopeRef,
): Promise<HealthRow> {
  await tx
    .insert(sendingTruckHealth)
    .values({ accountId, scopeKind: scope.kind, scopeKey: scope.key })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(sendingTruckHealth)
    .where(
      and(
        eq(sendingTruckHealth.accountId, accountId),
        eq(sendingTruckHealth.scopeKind, scope.kind),
        eq(sendingTruckHealth.scopeKey, scope.key),
      ),
    )
    .for("update");
  if (!row) throw new Error("health row missing");
  return row;
}

async function write(
  tx: Tx,
  row: HealthRow,
  patch: HealthPatch,
  now: Date,
): Promise<void> {
  await tx
    .update(sendingTruckHealth)
    .set({ ...patch, updatedAt: now })
    .where(
      and(
        eq(sendingTruckHealth.accountId, row.accountId),
        eq(sendingTruckHealth.scopeKind, row.scopeKind),
        eq(sendingTruckHealth.scopeKey, row.scopeKey),
      ),
    );
}

// probe slot release
export async function releaseProbes(tx: Tx, sendId: string): Promise<void> {
  await tx
    .update(sendingTruckHealth)
    .set({ probeSendId: null, probeStartedAt: null })
    .where(eq(sendingTruckHealth.probeSendId, sendId));
}

// probes on other scopes get no verdict
async function releaseOtherProbes(
  tx: Tx,
  sendId: string,
  accountId: string,
  scope: ScopeRef,
): Promise<void> {
  await tx
    .update(sendingTruckHealth)
    .set({ probeSendId: null, probeStartedAt: null })
    .where(
      and(
        eq(sendingTruckHealth.probeSendId, sendId),
        eq(sendingTruckHealth.accountId, accountId),
        sql`not (${sendingTruckHealth.scopeKind} = ${scope.kind} and ${sendingTruckHealth.scopeKey} = ${scope.key})`,
      ),
    );
}

// probe slot claim
export async function claimProbes(
  tx: Tx,
  input: {
    accountId: string;
    scopes: readonly ScopeRef[];
    sendId: string;
    now: Date;
  },
): Promise<boolean> {
  for (const scope of input.scopes) {
    // eslint-disable-next-line no-await-in-loop
    const claimed = await tx
      .update(sendingTruckHealth)
      .set({
        state: "half_open",
        probeSendId: input.sendId,
        probeStartedAt: input.now,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(sendingTruckHealth.accountId, input.accountId),
          eq(sendingTruckHealth.scopeKind, scope.kind),
          eq(sendingTruckHealth.scopeKey, scope.key),
          inArray(sendingTruckHealth.state, ["open", "half_open"]),
          or(
            eq(sendingTruckHealth.state, "half_open"),
            lte(sendingTruckHealth.openUntil, input.now),
          ),
          or(
            isNull(sendingTruckHealth.probeSendId),
            eq(sendingTruckHealth.probeSendId, input.sendId),
            isNull(sendingTruckHealth.probeStartedAt),
            lte(
              sendingTruckHealth.probeStartedAt,
              new Date(input.now.getTime() - PROBE_HOLD_MS),
            ),
          ),
        ),
      )
      .returning({ accountId: sendingTruckHealth.accountId });
    if (!claimed.length) {
      // eslint-disable-next-line no-await-in-loop
      await releaseProbes(tx, input.sendId);
      return false;
    }
  }
  return true;
}

// fault record
export async function recordFault(
  tx: Tx,
  input: {
    accountId: string;
    scope: ScopeRef;
    sendId: string | null;
    fault: Fault;
    settings: BreakerSettings;
    now: Date;
  },
): Promise<void> {
  const row = await lockRow(tx, input.accountId, input.scope);
  await write(
    tx,
    row,
    applyFault(
      row,
      { fault: input.fault, sendId: input.sendId, now: input.now },
      input.settings,
    ),
    input.now,
  );
  if (input.sendId)
    await releaseOtherProbes(tx, input.sendId, input.accountId, input.scope);
}

// success record
export async function recordSuccess(
  tx: Tx,
  input: {
    accountId: string;
    scopes: readonly ScopeRef[];
    sendId: string;
    now: Date;
  },
): Promise<void> {
  for (const scope of input.scopes) {
    // eslint-disable-next-line no-await-in-loop
    const [peek] = await tx
      .select()
      .from(sendingTruckHealth)
      .where(
        and(
          eq(sendingTruckHealth.accountId, input.accountId),
          eq(sendingTruckHealth.scopeKind, scope.kind),
          eq(sendingTruckHealth.scopeKey, scope.key),
        ),
      );
    if (!peek) continue;
    if (peek.probeSendId !== input.sendId && peek.consecutiveFaults === 0)
      continue;
    // eslint-disable-next-line no-await-in-loop
    const row = await lockRow(tx, input.accountId, scope);
    const patch = applySuccess(row, input);
    // eslint-disable-next-line no-await-in-loop
    if (patch) await write(tx, row, patch, input.now);
  }
  await releaseProbes(tx, input.sendId);
}

// probe verdictless end
export async function endProbesWithoutVerdict(
  tx: Tx,
  sendId: string,
): Promise<void> {
  await releaseProbes(tx, sendId);
}

// probe with unknown outcome
export async function reopenProbes(
  tx: Tx,
  input: { sendId: string; settings: BreakerSettings; now: Date },
): Promise<void> {
  const held = await tx
    .select()
    .from(sendingTruckHealth)
    .where(eq(sendingTruckHealth.probeSendId, input.sendId))
    .for("update");
  for (const row of held) {
    const patch =
      applyProbeUnknown(row, input, input.settings) ??
      applyProbeRelease(row, input.sendId);
    // eslint-disable-next-line no-await-in-loop
    if (patch) await write(tx, row, patch, input.now);
  }
}

// readiness snapshot write
export async function recordReadiness(
  accountId: string,
  readiness: TruckReadiness,
  at: Date = new Date(),
): Promise<void> {
  await db()
    .insert(sendingTruckHealth)
    .values({
      accountId,
      scopeKind: "account",
      scopeKey: "",
      readiness,
      lastInspectedAt: at,
      updatedAt: at,
    })
    .onConflictDoUpdate({
      target: [
        sendingTruckHealth.accountId,
        sendingTruckHealth.scopeKind,
        sendingTruckHealth.scopeKey,
      ],
      set: { readiness, lastInspectedAt: at, updatedAt: at },
    });
}

export interface HealthRefreshResult {
  inspected: number;
  failed: number;
}

// health cron step
export async function refreshTruckHealth(): Promise<HealthRefreshResult> {
  const trucks = await db()
    .select({
      account: publisherSendgridAccount,
      connection: sendingConnection,
    })
    .from(publisherSendgridAccount)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.accountId, publisherSendgridAccount.id),
    )
    .where(sql`${publisherSendgridAccount.operatorState} <> 'retired'`);
  const result = { inspected: 0, failed: 0 };
  for (const truck of trucks) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const readiness = await sendingAdapterFor(truck.account.provider).inspect(
        truck,
      );
      // eslint-disable-next-line no-await-in-loop
      await recordReadiness(truck.account.id, readiness);
      result.inspected += 1;
    } catch (error) {
      result.failed += 1;
      logger().warn(
        {
          accountId: truck.account.id,
          code:
            error instanceof Error && "code" in error
              ? String(error.code)
              : "inspection_failed",
        },
        "truck readiness refresh failed",
      );
      // eslint-disable-next-line no-await-in-loop
      await recordReadiness(truck.account.id, {
        ready: false,
        findings: ["inspection_failed"],
      });
    }
  }
  return result;
}

// outcome health
export async function recordOutcomeHealth(
  tx: Tx,
  input: {
    accountId: string;
    sendId: string;
    senderDomain: string | null;
    outcome: SubmitOutcome;
    settings: BreakerSettings;
    now: Date;
  },
): Promise<void> {
  const { accountId, sendId, outcome, settings, now } = input;
  const domain = input.senderDomain ? domainScope(input.senderDomain) : null;
  const fault = (scope: ScopeRef, code: string, deferSeconds: number) =>
    recordFault(tx, {
      accountId,
      scope,
      sendId,
      fault: {
        faultClass: outcome.kind,
        code,
        deferMs: deferSeconds * 1000,
      },
      settings,
      now,
    });
  switch (outcome.kind) {
    case "accepted":
      await recordSuccess(tx, {
        accountId,
        scopes: domain ? [ACCOUNT_SCOPE, domain] : [ACCOUNT_SCOPE],
        sendId,
        now,
      });
      return;
    case "rate_limited":
      await fault(
        ACCOUNT_SCOPE,
        String(outcome.status),
        settings.shortDeferSeconds,
      );
      return;
    case "refused_truck":
      await fault(
        ACCOUNT_SCOPE,
        String(outcome.status),
        settings.refusalDeferSeconds,
      );
      return;
    case "refused_scope":
      await fault(
        domain ?? ACCOUNT_SCOPE,
        String(outcome.status),
        settings.refusalDeferSeconds,
      );
      return;
    case "rejected_message":
      await endProbesWithoutVerdict(tx, sendId);
      return;
    case "unknown":
      await reopenProbes(tx, { sendId, settings, now });
  }
}

// failed live check
export async function recordVerificationFault(
  tx: Tx,
  input: {
    accountId: string;
    sendId: string;
    code: string;
    settings: BreakerSettings;
    now: Date;
  },
): Promise<void> {
  if (input.code.startsWith("pinned_")) {
    await releaseProbes(tx, input.sendId);
    return;
  }
  await recordFault(tx, {
    accountId: input.accountId,
    scope: ACCOUNT_SCOPE,
    sendId: input.sendId,
    fault: {
      faultClass: "verification_failed",
      code: input.code,
      deferMs: input.settings.shortDeferSeconds * 1000,
    },
    settings: input.settings,
    now: input.now,
  });
}
