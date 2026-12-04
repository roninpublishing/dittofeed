import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import {
  newsletterCapacityUsage,
  publisherSendgridAccount,
  sendingIp,
  sendingIpBudget,
} from "../db/publisherSchema";
import { newsletterCapacityLimits, windowStart } from "./capacity";
import { CapacityScope, RoutedSend } from "./types";

// physical windows
export function physicalWindows(
  physical: (typeof sendingIp.$inferSelect)[],
  now: Date,
) {
  const limits = physical.map((ip) => newsletterCapacityLimits(ip, now));
  return [
    {
      seconds: 3600,
      limit: Math.min(...limits.map((limit) => limit.hourly)),
    },
    {
      seconds: 86400,
      limit: Math.min(...limits.map((limit) => limit.daily)),
    },
  ];
}

/**
 * A provider may choose any candidate. Charge the entire message to every
 * physical budget, never a divided/summed approximation of pool capacity.
 */
export function ipCapacityScope(row: RoutedSend): CapacityScope {
  return {
    kind: "ip",
    async check(tx, now, held) {
      if (!row.candidateIpIds.length || row.recipientCount <= 0) return null;
      const candidates = await tx
        .select()
        .from(sendingIp)
        .where(
          and(
            inArray(sendingIp.id, row.candidateIpIds),
            eq(sendingIp.accountId, row.accountId),
            eq(sendingIp.publisherId, row.publisherId),
          ),
        );
      if (candidates.length !== new Set(row.candidateIpIds).size) return null;
      const canonicalIds = [
        ...new Set(candidates.map((ip) => ip.canonicalIpId)),
      ].sort();
      // All accounts/publishers lock the same roots in the same order.
      for (const id of canonicalIds) {
        // eslint-disable-next-line no-await-in-loop
        const [root] = await tx
          .select()
          .from(sendingIp)
          .where(eq(sendingIp.id, id))
          .for("update");
        if (!root || root.canonicalIpId !== id) return null;
      }
      const verified = await tx
        .select({
          ip: sendingIp,
          accountRevision: publisherSendgridAccount.revision,
        })
        .from(sendingIp)
        .innerJoin(
          publisherSendgridAccount,
          and(
            eq(publisherSendgridAccount.id, sendingIp.accountId),
            eq(publisherSendgridAccount.publisherId, sendingIp.publisherId),
          ),
        )
        .where(
          and(
            inArray(sendingIp.canonicalIpId, canonicalIds),
            isNotNull(sendingIp.providerVerifiedAt),
          ),
        );
      // peer restrictions
      const peers = verified.map(({ ip }) => ip);
      // A local claim of an address is not evidence of provider ownership. Draft
      // aliases cannot constrain other accounts, nor authorize their own sends.
      if (
        candidates.some(
          (ip) =>
            !verified.some(
              (peer) =>
                peer.ip.id === ip.id &&
                peer.ip.verifiedAccountRevision === peer.accountRevision,
            ),
        )
      )
        return null;
      const reservations: {
        ipId: string;
        start: Date;
        seconds: number;
        counted: boolean;
      }[] = [];
      for (const ipId of canonicalIds) {
        const physical = peers.filter((ip) => ip.canonicalIpId === ipId);
        if (!physical.length || physical.some((ip) => ip.status !== "active"))
          return null;
        const windows = physicalWindows(physical, now);
        for (const w of windows) {
          const start = windowStart(now, w.seconds);
          // held charge
          if (
            held.some(
              (charge) =>
                charge.scopeKey === ipId &&
                charge.windowSeconds === w.seconds &&
                charge.windowStart === start.toISOString(),
            )
          )
            continue;
          // eslint-disable-next-line no-await-in-loop
          const [budget] = await tx
            .select()
            .from(sendingIpBudget)
            .where(
              and(
                eq(sendingIpBudget.ipId, ipId),
                eq(sendingIpBudget.windowStart, start),
                eq(sendingIpBudget.windowSeconds, w.seconds),
              ),
            )
            .limit(1);
          if ((budget?.reserved ?? 0) + row.recipientCount > w.limit)
            return null;
          // newsletter share
          const counted = !!row.share && row.share.percent < 100;
          if (counted && row.share) {
            // eslint-disable-next-line no-await-in-loop
            const [usage] = await tx
              .select()
              .from(newsletterCapacityUsage)
              .where(
                and(
                  eq(newsletterCapacityUsage.newsletterId, row.share.newsletterId),
                  eq(newsletterCapacityUsage.ipId, ipId),
                  eq(newsletterCapacityUsage.windowStart, start),
                  eq(newsletterCapacityUsage.windowSeconds, w.seconds),
                ),
              )
              .limit(1);
            const cap = Math.ceil((w.limit * row.share.percent) / 100);
            if ((usage?.reserved ?? 0) + row.recipientCount > cap) return null;
          }
          reservations.push({ ipId, start, seconds: w.seconds, counted });
        }
      }
      // Write only after ALL candidates/windows pass: deferral consumes nothing.
      return {
        charges: reservations.map((reservation) => ({
          scopeKind: "ip" as const,
          scopeKey: reservation.ipId,
          windowStart: reservation.start.toISOString(),
          windowSeconds: reservation.seconds,
          amount: row.recipientCount,
          ...(reservation.counted && row.share
            ? { newsletterId: row.share.newsletterId }
            : {}),
        })),
        async commit(writer) {
          for (const reservation of reservations) {
            // eslint-disable-next-line no-await-in-loop
            await writer
              .insert(sendingIpBudget)
              .values({
                ipId: reservation.ipId,
                windowStart: reservation.start,
                windowSeconds: reservation.seconds,
                reserved: row.recipientCount,
              })
              .onConflictDoUpdate({
                target: [
                  sendingIpBudget.ipId,
                  sendingIpBudget.windowStart,
                  sendingIpBudget.windowSeconds,
                ],
                set: {
                  reserved: sql`${sendingIpBudget.reserved} + ${row.recipientCount}`,
                },
              });
            if (!reservation.counted || !row.share) continue;
            // eslint-disable-next-line no-await-in-loop
            await writer
              .insert(newsletterCapacityUsage)
              .values({
                newsletterId: row.share.newsletterId,
                ipId: reservation.ipId,
                windowStart: reservation.start,
                windowSeconds: reservation.seconds,
                reserved: row.recipientCount,
              })
              .onConflictDoUpdate({
                target: [
                  newsletterCapacityUsage.newsletterId,
                  newsletterCapacityUsage.ipId,
                  newsletterCapacityUsage.windowStart,
                  newsletterCapacityUsage.windowSeconds,
                ],
                set: {
                  reserved: sql`${newsletterCapacityUsage.reserved} + ${row.recipientCount}`,
                },
              });
          }
        },
      };
    },
  };
}
