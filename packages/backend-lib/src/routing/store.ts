import { and, eq, or } from "drizzle-orm";
import { EspSelection } from "isomorphic-lib/src/publications";

import { Db, db } from "../db";
import {
  BreakerOverrides,
  newsletter,
  publisher,
  publisherSendgridAccount,
  routingEntry,
  routingPolicy,
  sendingIp,
  sendingPool,
} from "../db/publisherSchema";
// eslint-disable-next-line import/no-cycle
import { selectionResources } from "../newsletterInfrastructure";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { recordPublisherAudit } from "../publisherAudit";
import { breakerError, cleanBreaker } from "./breaker";
import {
  EffectivePolicy,
  entryKey,
  laneKey,
  pinLevel,
  PolicyEntry,
  PolicyLevel,
  resolvePolicy,
  ROUTING_DEFAULTS,
  RoutingLane,
  RoutingStickiness,
  selectionOf,
} from "./policy";

export const MAX_ROUTING_ENTRIES = 50;

function fail(code: string, status = 400): never {
  throw new NewsletterInfrastructureError(status, code);
}

export interface RoutingPolicyView {
  id: string;
  scope: "publisher" | "newsletter";
  newsletterId: string | null;
  revision: number;
  stickiness: RoutingStickiness | null;
  maxTruckAttempts: number | null;
  breaker: BreakerOverrides | null;
  replaceInherited: boolean;
  updatedBy: string;
  updatedAt: Date;
  entries: PolicyEntry[];
}

export interface RoutingEntryInput {
  accountId: string;
  lane: RoutingLane;
  tier?: number | null;
  weight?: number | null;
  state?: "include" | "exclude";
}

export interface PutRoutingInput {
  publisherId: string;
  newsletterId?: string | null;
  replaceInherited?: boolean;
  stickiness?: RoutingStickiness | null;
  maxTruckAttempts?: number | null;
  breaker?: BreakerOverrides | null;
  entries: RoutingEntryInput[];
  actor: string;
}

type Reader = Pick<Db, "select">;

function laneOfRow(row: {
  laneMode: "automatic" | "pool" | "ip";
  poolId: string | null;
  ipId: string | null;
}): RoutingLane {
  if (row.laneMode === "pool" && row.poolId)
    return { mode: "pool", poolId: row.poolId };
  if (row.laneMode === "ip" && row.ipId) return { mode: "ip", ipId: row.ipId };
  return { mode: "automatic" };
}

// policy views
export async function loadPolicyViews(
  publisherId: string,
  newsletterId?: string | null,
  reader: Reader = db(),
): Promise<{
  publisher: RoutingPolicyView | null;
  newsletter: RoutingPolicyView | null;
}> {
  const rows = await reader
    .select({ policy: routingPolicy, entry: routingEntry })
    .from(routingPolicy)
    .leftJoin(routingEntry, eq(routingEntry.policyId, routingPolicy.id))
    .where(
      and(
        eq(routingPolicy.publisherId, publisherId),
        newsletterId
          ? or(
              eq(routingPolicy.scope, "publisher"),
              eq(routingPolicy.newsletterId, newsletterId),
            )
          : eq(routingPolicy.scope, "publisher"),
      ),
    );
  const views = new Map<string, RoutingPolicyView>();
  for (const { policy, entry } of rows) {
    let view = views.get(policy.id);
    if (!view) {
      view = {
        id: policy.id,
        scope: policy.scope,
        newsletterId: policy.newsletterId,
        revision: policy.revision,
        stickiness: policy.stickiness,
        maxTruckAttempts: policy.maxTruckAttempts,
        breaker: policy.breaker,
        replaceInherited: policy.replaceInherited,
        updatedBy: policy.updatedBy,
        updatedAt: policy.updatedAt,
        entries: [],
      };
      views.set(policy.id, view);
    }
    if (entry)
      view.entries.push({
        accountId: entry.accountId,
        lane: laneOfRow(entry),
        tier: entry.tier,
        weight: entry.weight,
        state: entry.state,
      });
  }
  const all = [...views.values()];
  for (const view of all)
    view.entries.sort((a, b) => entryKey(a).localeCompare(entryKey(b)));
  return {
    publisher: all.find((view) => view.scope === "publisher") ?? null,
    newsletter: all.find((view) => view.scope === "newsletter") ?? null,
  };
}

function levelOf(
  view: RoutingPolicyView | null,
  source: string,
): PolicyLevel[] {
  return view
    ? [
        {
          source,
          replaceInherited: view.replaceInherited,
          stickiness: view.stickiness,
          maxTruckAttempts: view.maxTruckAttempts,
          breaker: view.breaker,
          entries: view.entries,
        },
      ]
    : [];
}

export interface LoadedPolicy {
  effective: EffectivePolicy;
  source: "pin" | "policy";
  revisions: { publisher: number | null; newsletter: number | null };
}

// effective policy
export async function loadEffectivePolicy(input: {
  publisherId: string;
  newsletterId: string;
  pin?: EspSelection | null;
}): Promise<LoadedPolicy> {
  if (input.pin) {
    const scoped = await loadPolicyViews(input.publisherId, input.newsletterId);
    return {
      effective: resolvePolicy([
        ...levelOf(scoped.publisher, "publisher"),
        ...levelOf(scoped.newsletter, "newsletter"),
        pinLevel(input.pin),
      ]),
      source: "pin",
      revisions: { publisher: null, newsletter: null },
    };
  }
  const views = await loadPolicyViews(input.publisherId, input.newsletterId);
  return {
    effective: resolvePolicy([
      ...levelOf(views.publisher, "publisher"),
      ...levelOf(views.newsletter, "newsletter"),
    ]),
    source: "policy",
    revisions: {
      publisher: views.publisher?.revision ?? null,
      newsletter: views.newsletter?.revision ?? null,
    },
  };
}

export async function getRoutingPolicies(input: {
  publisherId: string;
  newsletterId?: string | null;
}) {
  if (input.newsletterId) {
    const [row] = await db()
      .select({ id: newsletter.workspaceId })
      .from(newsletter)
      .where(
        and(
          eq(newsletter.workspaceId, input.newsletterId),
          eq(newsletter.publisherId, input.publisherId),
        ),
      );
    if (!row) fail("newsletter_not_found", 404);
  }
  const views = await loadPolicyViews(input.publisherId, input.newsletterId);
  const effective = resolvePolicy([
    ...levelOf(views.publisher, "publisher"),
    ...levelOf(views.newsletter, "newsletter"),
  ]);
  return { ...views, effective, defaults: ROUTING_DEFAULTS };
}

function normalize(input: PutRoutingInput): RoutingEntryInput[] {
  if (input.entries.length > MAX_ROUTING_ENTRIES)
    fail("too_many_routing_entries");
  if (input.newsletterId == null && input.replaceInherited)
    fail("publisher_policy_cannot_override");
  const seen = new Set<string>();
  for (const entry of input.entries) {
    const key = entryKey(entry);
    if (seen.has(key)) fail("duplicate_routing_entry");
    seen.add(key);
    if (
      entry.tier != null &&
      (!Number.isInteger(entry.tier) || entry.tier < 0 || entry.tier > 100)
    )
      fail("invalid_routing_tier");
    if (
      entry.weight != null &&
      (!Number.isInteger(entry.weight) ||
        entry.weight < 1 ||
        entry.weight > 1000)
    )
      fail("invalid_routing_weight");
    if (input.newsletterId == null && entry.state === "exclude")
      fail("publisher_policy_cannot_override");
  }
  if (
    input.maxTruckAttempts != null &&
    (!Number.isInteger(input.maxTruckAttempts) ||
      input.maxTruckAttempts < 1 ||
      input.maxTruckAttempts > 10)
  )
    fail("invalid_max_truck_attempts");
  if (breakerError(input.breaker)) fail("invalid_breaker_setting");
  return input.entries;
}

// lane ownership
async function requireLane(publisherId: string, entry: RoutingEntryInput) {
  const [account] = await db()
    .select({ id: publisherSendgridAccount.id })
    .from(publisherSendgridAccount)
    .where(
      and(
        eq(publisherSendgridAccount.id, entry.accountId),
        eq(publisherSendgridAccount.publisherId, publisherId),
      ),
    );
  if (!account) fail("esp_account_not_found", 404);
  if (entry.lane.mode === "pool") {
    const [pool] = await db()
      .select({ id: sendingPool.id })
      .from(sendingPool)
      .where(
        and(
          eq(sendingPool.id, entry.lane.poolId),
          eq(sendingPool.accountId, entry.accountId),
        ),
      );
    if (!pool) fail("pool_account_mismatch");
  }
  if (entry.lane.mode === "ip") {
    const [ip] = await db()
      .select({ id: sendingIp.id })
      .from(sendingIp)
      .where(
        and(
          eq(sendingIp.id, entry.lane.ipId),
          eq(sendingIp.accountId, entry.accountId),
        ),
      );
    if (!ip) fail("ip_account_mismatch");
  }
}

function snapshot(
  view: Pick<
    RoutingPolicyView,
    | "replaceInherited"
    | "stickiness"
    | "maxTruckAttempts"
    | "breaker"
    | "entries"
  > | null,
): Record<string, unknown> | null {
  if (!view) return null;
  return {
    replaceInherited: view.replaceInherited,
    stickiness: view.stickiness,
    maxTruckAttempts: view.maxTruckAttempts,
    breaker: view.breaker,
    entries: view.entries.map((entry) => ({
      accountId: entry.accountId,
      lane: laneKey(entry.lane),
      tier: entry.tier,
      weight: entry.weight,
      state: entry.state,
    })),
  };
}

// policy replace
export async function putRoutingPolicy(input: PutRoutingInput) {
  const entries = normalize(input);
  if (input.newsletterId) {
    const [row] = await db()
      .select({ id: newsletter.workspaceId })
      .from(newsletter)
      .where(
        and(
          eq(newsletter.workspaceId, input.newsletterId),
          eq(newsletter.publisherId, input.publisherId),
        ),
      );
    if (!row) fail("newsletter_not_found", 404);
  }
  for (const entry of entries) {
    if (entry.state === "exclude") {
      // eslint-disable-next-line no-await-in-loop
      await requireLane(input.publisherId, entry);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await selectionResources(input.publisherId, selectionOf(entry));
    }
  }
  const next = {
    replaceInherited: input.replaceInherited ?? false,
    stickiness: input.stickiness ?? null,
    maxTruckAttempts: input.maxTruckAttempts ?? null,
    breaker: cleanBreaker(input.breaker),
    entries: entries
      .map((entry) => ({
        accountId: entry.accountId,
        lane: entry.lane,
        tier: entry.tier ?? null,
        weight: entry.weight ?? null,
        state: entry.state ?? ("include" as const),
      }))
      .sort((a, b) => entryKey(a).localeCompare(entryKey(b))),
  };
  const empty =
    input.newsletterId != null &&
    !next.replaceInherited &&
    next.stickiness === null &&
    next.maxTruckAttempts === null &&
    next.breaker === null &&
    next.entries.length === 0;
  return db().transaction(async (tx) => {
    // publisher lock
    const [parent] = await tx
      .select({ id: publisher.workspaceId })
      .from(publisher)
      .where(eq(publisher.workspaceId, input.publisherId))
      .for("update");
    if (!parent) fail("publisher_not_found", 404);
    const scoped = await loadPolicyViews(
      input.publisherId,
      input.newsletterId,
      tx,
    );
    const previous = input.newsletterId ? scoped.newsletter : scoped.publisher;
    const before = snapshot(previous);
    const after = empty ? null : snapshot(next);
    if (JSON.stringify(before) === JSON.stringify(after))
      return { revision: previous?.revision ?? 0, changed: false };
    let revision = 0;
    if (previous) {
      await tx
        .delete(routingEntry)
        .where(eq(routingEntry.policyId, previous.id));
    }
    if (empty) {
      if (previous)
        await tx.delete(routingPolicy).where(eq(routingPolicy.id, previous.id));
    } else {
      let policyId = previous?.id;
      if (previous) {
        revision = previous.revision + 1;
        await tx
          .update(routingPolicy)
          .set({
            revision,
            stickiness: next.stickiness,
            maxTruckAttempts: next.maxTruckAttempts,
            breaker: next.breaker,
            replaceInherited: next.replaceInherited,
            updatedBy: input.actor,
          })
          .where(eq(routingPolicy.id, previous.id));
      } else {
        revision = 1;
        const [created] = await tx
          .insert(routingPolicy)
          .values({
            publisherId: input.publisherId,
            scope: input.newsletterId ? "newsletter" : "publisher",
            newsletterId: input.newsletterId ?? null,
            revision,
            stickiness: next.stickiness,
            maxTruckAttempts: next.maxTruckAttempts,
            breaker: next.breaker,
            replaceInherited: next.replaceInherited,
            updatedBy: input.actor,
          })
          .returning({ id: routingPolicy.id });
        policyId = created!.id;
      }
      if (next.entries.length)
        await tx.insert(routingEntry).values(
          next.entries.map((entry) => ({
            policyId: policyId!,
            accountId: entry.accountId,
            laneKey: laneKey(entry.lane),
            laneMode: entry.lane.mode,
            poolId: entry.lane.mode === "pool" ? entry.lane.poolId : null,
            ipId: entry.lane.mode === "ip" ? entry.lane.ipId : null,
            tier: entry.tier,
            weight: entry.weight,
            state: entry.state,
          })),
        );
    }
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      newsletterId: input.newsletterId ?? null,
      actor: input.actor,
      action: "routing.policy.update",
      targetType: input.newsletterId
        ? "newsletter_routing_policy"
        : "publisher_routing_policy",
      targetId: input.newsletterId ?? input.publisherId,
      previous: before,
      next: after,
    });
    return { revision, changed: true };
  });
}
