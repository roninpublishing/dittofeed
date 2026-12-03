import { and, eq, sql } from "drizzle-orm";

import {
  AttemptCharge,
  newsletterCapacityUsage,
  sendingIp,
  sendingIpBudget,
} from "../db/publisherSchema";
import { RoutedSend, SendingAdapter, SendingTruck, Tx } from "./types";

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

export async function reserveCapacity(
  tx: Tx,
  adapter: SendingAdapter,
  row: RoutedSend,
  truck: SendingTruck,
  now: Date,
  held: AttemptCharge[] = [],
): Promise<AttemptCharge[] | null> {
  const scopes = adapter.capacityScopes(row, truck, now);
  if (!scopes.length) return null;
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
  const ordered = [...charges].sort(
    (a, b) =>
      a.scopeKey.localeCompare(b.scopeKey) || a.windowSeconds - b.windowSeconds,
  );
  for (const charge of ordered) {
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
}
