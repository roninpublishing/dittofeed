import { and, eq, or, sql } from "drizzle-orm";

import {
  AttemptCharge,
  newsletterCapacityUsage,
  newsletterScopeUsage,
  sendingIp,
  sendingIpBudget,
  sendingScopeBudget,
  sendingScopePolicy,
} from "../db/publisherSchema";
import {
  CapacityScope,
  RoutedSend,
  SendingAdapter,
  SendingTruck,
  Tx,
} from "./types";

export function newsletterCapacityLimits(
  ip: Pick<
    typeof sendingIp.$inferSelect,
    "hourlyLimit" | "dailyLimit" | "warmupStartedAt" | "warmupSchedule"
  >,
  now: Date,
) {
  let hourly = ip.hourlyLimit;
  let daily = ip.dailyLimit;
  if (ip.warmupStartedAt) {
    const days = Math.floor(
      (now.getTime() - ip.warmupStartedAt.getTime()) / 86_400_000,
    );
    let current: (typeof ip.warmupSchedule)[number] | undefined;
    for (const step of ip.warmupSchedule) {
      if (
        step.afterDays <= days &&
        (!current || step.afterDays >= current.afterDays)
      )
        current = step;
    }
    if (!current) return { hourly: 0, daily: 0 };
    hourly = Math.min(hourly, current.hourlyLimit);
    daily = Math.min(daily, current.dailyLimit);
  }
  return { hourly: Math.max(0, hourly), daily: Math.max(0, daily) };
}
export function windowStart(now: Date, seconds: number) {
  return new Date(
    Math.floor(now.getTime() / (seconds * 1000)) * seconds * 1000,
  );
}

export function normalizeScopeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

export const SCOPE_WINDOWS = [3600, 86_400] as const;

type ScopePolicy = typeof sendingScopePolicy.$inferSelect;

function sameWindow(
  charge: AttemptCharge,
  policy: Pick<ScopePolicy, "accountId" | "scopeKind" | "scopeKey">,
  start: Date,
  seconds: number,
) {
  return (
    charge.scopeKind === policy.scopeKind &&
    charge.scopeKey === policy.scopeKey &&
    charge.accountId === policy.accountId &&
    charge.windowSeconds === seconds &&
    charge.windowStart === start.toISOString()
  );
}

const NO_CHARGE = { charges: [], commit: () => Promise.resolve() };

// account and domain policies
export function policyCapacityScope(row: RoutedSend): CapacityScope {
  return {
    kind: "policy",
    async check(tx, now, held) {
      if (row.recipientCount <= 0) return NO_CHARGE;
      const domain = row.fromDomain ? normalizeScopeDomain(row.fromDomain) : "";
      // lock order: kind, key
      const policies = await tx
        .select()
        .from(sendingScopePolicy)
        .where(
          and(
            eq(sendingScopePolicy.accountId, row.accountId),
            or(
              eq(sendingScopePolicy.scopeKind, "account"),
              domain
                ? and(
                    eq(sendingScopePolicy.scopeKind, "domain"),
                    eq(sendingScopePolicy.scopeKey, domain),
                  )
                : undefined,
            ),
          ),
        )
        .orderBy(sendingScopePolicy.scopeKind, sendingScopePolicy.scopeKey)
        .for("update");
      if (!policies.length) return NO_CHARGE;
      const reservations: {
        policy: ScopePolicy;
        start: Date;
        seconds: number;
        counted: boolean;
      }[] = [];
      for (const policy of policies) {
        // paused never admits
        if (policy.status !== "active") return null;
        const limits = newsletterCapacityLimits(policy, now);
        for (const seconds of SCOPE_WINDOWS) {
          const limit = seconds === 3600 ? limits.hourly : limits.daily;
          const start = windowStart(now, seconds);
          if (held.some((charge) => sameWindow(charge, policy, start, seconds)))
            continue;
          // eslint-disable-next-line no-await-in-loop
          const [budget] = await tx
            .select()
            .from(sendingScopeBudget)
            .where(
              and(
                eq(sendingScopeBudget.accountId, policy.accountId),
                eq(sendingScopeBudget.scopeKind, policy.scopeKind),
                eq(sendingScopeBudget.scopeKey, policy.scopeKey),
                eq(sendingScopeBudget.windowStart, start),
                eq(sendingScopeBudget.windowSeconds, seconds),
              ),
            )
            .limit(1);
          if ((budget?.reserved ?? 0) + row.recipientCount > limit) return null;
          // newsletter share
          const counted = !!row.share && row.share.percent < 100;
          if (counted && row.share) {
            // eslint-disable-next-line no-await-in-loop
            const [usage] = await tx
              .select()
              .from(newsletterScopeUsage)
              .where(
                and(
                  eq(newsletterScopeUsage.newsletterId, row.share.newsletterId),
                  eq(newsletterScopeUsage.accountId, policy.accountId),
                  eq(newsletterScopeUsage.scopeKind, policy.scopeKind),
                  eq(newsletterScopeUsage.scopeKey, policy.scopeKey),
                  eq(newsletterScopeUsage.windowStart, start),
                  eq(newsletterScopeUsage.windowSeconds, seconds),
                ),
              )
              .limit(1);
            const cap = Math.ceil((limit * row.share.percent) / 100);
            if ((usage?.reserved ?? 0) + row.recipientCount > cap) return null;
          }
          reservations.push({ policy, start, seconds, counted });
        }
      }
      return {
        charges: reservations.map(({ policy, start, seconds, counted }) => ({
          scopeKind: policy.scopeKind,
          scopeKey: policy.scopeKey,
          accountId: policy.accountId,
          windowStart: start.toISOString(),
          windowSeconds: seconds,
          amount: row.recipientCount,
          ...(counted && row.share
            ? { newsletterId: row.share.newsletterId }
            : {}),
        })),
        async commit(writer) {
          for (const { policy, start, seconds, counted } of reservations) {
            // eslint-disable-next-line no-await-in-loop
            await writer
              .insert(sendingScopeBudget)
              .values({
                accountId: policy.accountId,
                scopeKind: policy.scopeKind,
                scopeKey: policy.scopeKey,
                windowStart: start,
                windowSeconds: seconds,
                reserved: row.recipientCount,
              })
              .onConflictDoUpdate({
                target: [
                  sendingScopeBudget.accountId,
                  sendingScopeBudget.scopeKind,
                  sendingScopeBudget.scopeKey,
                  sendingScopeBudget.windowStart,
                  sendingScopeBudget.windowSeconds,
                ],
                set: {
                  reserved: sql`${sendingScopeBudget.reserved} + ${row.recipientCount}`,
                },
              });
            if (!counted || !row.share) continue;
            // eslint-disable-next-line no-await-in-loop
            await writer
              .insert(newsletterScopeUsage)
              .values({
                newsletterId: row.share.newsletterId,
                accountId: policy.accountId,
                scopeKind: policy.scopeKind,
                scopeKey: policy.scopeKey,
                windowStart: start,
                windowSeconds: seconds,
                reserved: row.recipientCount,
              })
              .onConflictDoUpdate({
                target: [
                  newsletterScopeUsage.newsletterId,
                  newsletterScopeUsage.accountId,
                  newsletterScopeUsage.scopeKind,
                  newsletterScopeUsage.scopeKey,
                  newsletterScopeUsage.windowStart,
                  newsletterScopeUsage.windowSeconds,
                ],
                set: {
                  reserved: sql`${newsletterScopeUsage.reserved} + ${row.recipientCount}`,
                },
              });
          }
        },
      };
    },
  };
}

// all-or-nothing reservation
export async function reserveCapacity(
  tx: Tx,
  adapter: SendingAdapter,
  row: RoutedSend,
  truck: SendingTruck,
  now: Date,
  held: AttemptCharge[] = [],
): Promise<AttemptCharge[] | null> {
  const scopes = [
    ...adapter.capacityScopes(row, truck, now),
    policyCapacityScope(row),
  ];
  const reservations = [];
  for (const scope of scopes) {
    // eslint-disable-next-line no-await-in-loop
    const reservation = await scope.check(tx, now, held);
    if (!reservation) return null;
    reservations.push(reservation);
  }
  // commit after all checks
  for (const reservation of reservations) {
    // eslint-disable-next-line no-await-in-loop
    await reservation.commit(tx);
  }
  return reservations.flatMap((reservation) => reservation.charges);
}

// release charges
export async function releaseCharges(
  tx: Tx,
  charges: AttemptCharge[],
): Promise<void> {
  const ips = charges
    .filter((charge) => charge.scopeKind === "ip")
    .sort(
      (a, b) =>
        a.scopeKey.localeCompare(b.scopeKey) ||
        a.windowSeconds - b.windowSeconds,
    );
  for (const charge of ips) {
    // eslint-disable-next-line no-await-in-loop
    await tx
      .update(sendingIpBudget)
      .set({
        reserved: sql`greatest(${sendingIpBudget.reserved} - ${charge.amount}, 0)`,
      })
      .where(
        and(
          eq(sendingIpBudget.ipId, charge.scopeKey),
          eq(sendingIpBudget.windowStart, new Date(charge.windowStart)),
          eq(sendingIpBudget.windowSeconds, charge.windowSeconds),
        ),
      );
    if (!charge.newsletterId) continue;
    // eslint-disable-next-line no-await-in-loop
    await tx
      .update(newsletterCapacityUsage)
      .set({
        reserved: sql`greatest(${newsletterCapacityUsage.reserved} - ${charge.amount}, 0)`,
      })
      .where(
        and(
          eq(newsletterCapacityUsage.newsletterId, charge.newsletterId),
          eq(newsletterCapacityUsage.ipId, charge.scopeKey),
          eq(newsletterCapacityUsage.windowStart, new Date(charge.windowStart)),
          eq(newsletterCapacityUsage.windowSeconds, charge.windowSeconds),
        ),
      );
  }
  // scope charges
  const scopes = charges
    .flatMap((charge) =>
      charge.scopeKind !== "ip" && charge.accountId
        ? [
            {
              ...charge,
              scopeKind: charge.scopeKind,
              accountId: charge.accountId,
            },
          ]
        : [],
    )
    .sort(
      (a, b) =>
        a.accountId.localeCompare(b.accountId) ||
        a.scopeKind.localeCompare(b.scopeKind) ||
        a.scopeKey.localeCompare(b.scopeKey) ||
        a.windowSeconds - b.windowSeconds,
    );
  for (const charge of scopes) {
    const at = new Date(charge.windowStart);
    // eslint-disable-next-line no-await-in-loop
    await tx
      .update(sendingScopeBudget)
      .set({
        reserved: sql`greatest(${sendingScopeBudget.reserved} - ${charge.amount}, 0)`,
      })
      .where(
        and(
          eq(sendingScopeBudget.accountId, charge.accountId),
          eq(sendingScopeBudget.scopeKind, charge.scopeKind),
          eq(sendingScopeBudget.scopeKey, charge.scopeKey),
          eq(sendingScopeBudget.windowStart, at),
          eq(sendingScopeBudget.windowSeconds, charge.windowSeconds),
        ),
      );
    if (!charge.newsletterId) continue;
    // eslint-disable-next-line no-await-in-loop
    await tx
      .update(newsletterScopeUsage)
      .set({
        reserved: sql`greatest(${newsletterScopeUsage.reserved} - ${charge.amount}, 0)`,
      })
      .where(
        and(
          eq(newsletterScopeUsage.newsletterId, charge.newsletterId),
          eq(newsletterScopeUsage.accountId, charge.accountId),
          eq(newsletterScopeUsage.scopeKind, charge.scopeKind),
          eq(newsletterScopeUsage.scopeKey, charge.scopeKey),
          eq(newsletterScopeUsage.windowStart, at),
          eq(newsletterScopeUsage.windowSeconds, charge.windowSeconds),
        ),
      );
  }
}
