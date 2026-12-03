import { eq } from "drizzle-orm";

import { db } from "../src/db";
import {
  newsletter,
  routingEntry,
  routingPolicy,
} from "../src/db/publisherSchema";
import { EspSelection } from "../src/types";

// newsletter route as migrated from a default
export async function setDefaultRoute(
  newsletterId: string,
  selection: EspSelection | null,
): Promise<void> {
  const [owner] = await db()
    .select({ publisherId: newsletter.publisherId })
    .from(newsletter)
    .where(eq(newsletter.workspaceId, newsletterId));
  if (!owner) throw new Error("newsletter fixture missing");
  await db()
    .delete(routingPolicy)
    .where(eq(routingPolicy.newsletterId, newsletterId));
  if (!selection) return;
  const [policy] = await db()
    .insert(routingPolicy)
    .values({
      publisherId: owner.publisherId,
      scope: "newsletter",
      newsletterId,
      replaceInherited: true,
      maxTruckAttempts: 1,
      updatedBy: "fixture",
    })
    .returning({ id: routingPolicy.id });
  const poolId = selection.mode === "pool" ? selection.poolId : null;
  const ipId = selection.mode === "ip" ? selection.ipId : null;
  await db()
    .insert(routingEntry)
    .values({
      policyId: policy!.id,
      accountId: selection.accountId,
      laneKey:
        selection.mode === "automatic"
          ? "automatic"
          : `${selection.mode}:${poolId ?? ipId ?? ""}`,
      laneMode: selection.mode,
      poolId,
      ipId,
      tier: 0,
      weight: 1,
      state: "include",
    });
}

export async function readDefaultRoute(
  newsletterId: string,
): Promise<EspSelection | null> {
  const [row] = await db()
    .select({
      accountId: routingEntry.accountId,
      laneMode: routingEntry.laneMode,
      poolId: routingEntry.poolId,
      ipId: routingEntry.ipId,
    })
    .from(routingPolicy)
    .innerJoin(routingEntry, eq(routingEntry.policyId, routingPolicy.id))
    .where(eq(routingPolicy.newsletterId, newsletterId));
  if (!row) return null;
  const { accountId, laneMode, poolId, ipId } = row;
  if (laneMode === "pool" && poolId) return { accountId, mode: "pool", poolId };
  if (laneMode === "ip" && ipId) return { accountId, mode: "ip", ipId };
  return { accountId, mode: "automatic" };
}
