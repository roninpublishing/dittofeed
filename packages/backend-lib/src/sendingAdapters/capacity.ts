import { sendingIp } from "../db/publisherSchema";
import { Send, SendingAdapter, SendingTruck, Tx } from "./types";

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
  row: Send,
  truck: SendingTruck,
  now: Date,
): Promise<boolean> {
  const scopes = adapter.capacityScopes(row, truck, now);
  if (!scopes.length) return false;
  const reservations = [];
  for (const scope of scopes) {
    // eslint-disable-next-line no-await-in-loop
    const reservation = await scope.check(tx, now);
    if (!reservation) return false;
    reservations.push(reservation);
  }
  // commit after all checks
  for (const reservation of reservations) {
    // eslint-disable-next-line no-await-in-loop
    await reservation.commit(tx);
  }
  return true;
}
