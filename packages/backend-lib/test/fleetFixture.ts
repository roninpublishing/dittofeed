import { inArray } from "drizzle-orm";

import { db } from "../src/db";
import { sendingTruckHealth } from "../src/db/publisherSchema";

// fresh readiness rows
export async function seedReadiness(
  accountIds: readonly string[],
  at: Date = new Date(),
  ready = true,
): Promise<void> {
  if (!accountIds.length) return;
  await db()
    .insert(sendingTruckHealth)
    .values(
      accountIds.map((accountId) => ({
        accountId,
        scopeKind: "account" as const,
        scopeKey: "",
        readiness: { ready, findings: ready ? [] : ["fixture"] },
        lastInspectedAt: at,
      })),
    )
    .onConflictDoUpdate({
      target: [
        sendingTruckHealth.accountId,
        sendingTruckHealth.scopeKind,
        sendingTruckHealth.scopeKey,
      ],
      set: {
        readiness: { ready, findings: ready ? [] : ["fixture"] },
        lastInspectedAt: at,
      },
    });
}

// end deferrals and circuits
export async function endTruckDeferrals(
  accountIds: readonly string[],
): Promise<void> {
  if (!accountIds.length) return;
  await db()
    .update(sendingTruckHealth)
    .set({
      state: "ok",
      deferUntil: null,
      openUntil: null,
      cooldownSeconds: 0,
      consecutiveFaults: 0,
      faultTimes: [],
      probeSendId: null,
      probeStartedAt: null,
    })
    .where(inArray(sendingTruckHealth.accountId, [...accountIds]));
}
