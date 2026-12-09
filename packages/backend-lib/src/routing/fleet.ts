import { and, eq, gte, inArray, sql } from "drizzle-orm";

import { db } from "../db";
import {
  newsletterSendAttempt,
  ProviderWritesSource,
  publisherSendgridAccount,
  sendingConnection,
  sendingIp,
  sendingIpBudget,
  SendingScopeKind,
  sendingScopePolicy,
  sendingTruckHealth,
  TruckCircuitState,
  TruckOperatorState,
  WebhookMode,
  WebhookSyncState,
} from "../db/publisherSchema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { recordPublisherAudit } from "../publisherAudit";
import {
  newsletterCapacityLimits,
  windowStart,
} from "../sendingAdapters/capacity";
import {
  isSandboxAccount,
  isTrialAccount,
  ProviderCapabilities,
  providerCapabilities,
} from "../sendingAdapters/registry";
import {
  BreakerSettings,
  evaluateReadiness,
  HealthRow,
  recentFaults,
  resolveBreaker,
} from "./breaker";
import { loadScopeBudgets, policyWindows } from "./scopes";
import { loadPolicyViews } from "./store";

export const TRUCK_STATES: readonly TruckOperatorState[] = [
  "active",
  "paused",
  "draining",
  "retired",
];

export const FLEET_ACTIONS = ["pause_all", "resume_all"] as const;
export type FleetAction = (typeof FLEET_ACTIONS)[number];

function fail(code: string, status = 400): never {
  throw new NewsletterInfrastructureError(status, code);
}

// single truck state
export async function setTruckState(input: {
  publisherId: string;
  accountId: string;
  state: TruckOperatorState;
  reason?: string | null;
  actor: string;
}) {
  const reason = input.reason?.trim() || null;
  if (reason && reason.length > 200) fail("invalid_state_reason");
  return db().transaction(async (tx) => {
    const [account] = await tx
      .select()
      .from(publisherSendgridAccount)
      .where(
        and(
          eq(publisherSendgridAccount.id, input.accountId),
          eq(publisherSendgridAccount.publisherId, input.publisherId),
        ),
      )
      .for("update");
    if (!account) fail("esp_account_not_found", 404);
    if (account.operatorState === input.state)
      return {
        accountId: account.id,
        state: account.operatorState,
        changed: false,
      };
    const now = new Date();
    await tx
      .update(publisherSendgridAccount)
      .set({
        operatorState: input.state,
        stateReason: reason,
        stateChangedAt: now,
        stateChangedBy: input.actor,
        pausedByFleet: false,
      })
      .where(eq(publisherSendgridAccount.id, account.id));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.actor,
      action: "fleet.truck_state",
      targetType: "esp_account",
      targetId: account.id,
      previous: { state: account.operatorState },
      next: { state: input.state, reason },
    });
    return { accountId: account.id, state: input.state, changed: true };
  });
}

// publisher-wide pause and resume
export async function setFleetState(input: {
  publisherId: string;
  action: FleetAction;
  reason?: string | null;
  actor: string;
}) {
  const reason = input.reason?.trim() || null;
  if (reason && reason.length > 200) fail("invalid_state_reason");
  return db().transaction(async (tx) => {
    const accounts = await tx
      .select()
      .from(publisherSendgridAccount)
      .where(eq(publisherSendgridAccount.publisherId, input.publisherId))
      .orderBy(publisherSendgridAccount.id)
      .for("update");
    const pausing = input.action === "pause_all";
    const affected = accounts.filter((account) =>
      pausing
        ? account.operatorState === "active"
        : account.operatorState === "paused" && account.pausedByFleet,
    );
    if (!affected.length) return { action: input.action, affected: [] };
    const now = new Date();
    await tx
      .update(publisherSendgridAccount)
      .set({
        operatorState: pausing ? "paused" : "active",
        stateReason: pausing ? reason : null,
        stateChangedAt: now,
        stateChangedBy: input.actor,
        pausedByFleet: pausing,
      })
      .where(
        inArray(
          publisherSendgridAccount.id,
          affected.map((account) => account.id),
        ),
      );
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.actor,
      action: `fleet.${input.action}`,
      targetType: "publisher_fleet",
      targetId: input.publisherId,
      previous: {
        accounts: affected.map((account) => ({
          accountId: account.id,
          state: account.operatorState,
        })),
      },
      next: {
        state: pausing ? "paused" : "active",
        reason: pausing ? reason : null,
        accountIds: affected.map((account) => account.id),
      },
    });
    return {
      action: input.action,
      affected: affected.map((account) => account.id),
    };
  });
}

export interface FleetCapacity {
  scope: { kind: "ip" | SendingScopeKind; key: string } | null;
  window: "hourly" | "daily";
  limit: number;
  reserved: number;
  remaining: number;
}

export interface FleetScopeHealth {
  kind: string;
  key: string;
  health: TruckCircuitState;
  since: Date;
  deferUntil: Date | null;
  openUntil: Date | null;
  cooldownSeconds: number;
  recentFaults: number;
  lastFaultClass: string | null;
  lastFaultCode: string | null;
  lastFaultAt: Date | null;
}

export interface FleetTruck {
  accountId: string;
  name: string;
  provider: string;
  sandbox: boolean;
  trial: boolean;
  capabilities: ProviderCapabilities;
  region: string;
  connectionStatus: string | null;
  operatorState: TruckOperatorState;
  stateReason: string | null;
  stateChangedAt: Date | null;
  stateChangedBy: string | null;
  pausedByFleet: boolean;
  webhookMode: WebhookMode;
  allowProviderWrites: boolean;
  providerWritesSource: ProviderWritesSource | null;
  webhookSync: WebhookSyncState | null;
  readiness: {
    ready: boolean | null;
    fresh: boolean;
    findings: string[];
    warnings: string[];
    inspectedAt: Date | null;
  };
  health: FleetScopeHealth;
  scopes: FleetScopeHealth[];
  capacity: FleetCapacity | null;
  sent24h: number;
  refused24h: number;
  lastAcceptedAt: Date | null;
}

function scopeHealth(
  row: Pick<
    HealthRow,
    | "scopeKind"
    | "scopeKey"
    | "state"
    | "since"
    | "deferUntil"
    | "openUntil"
    | "cooldownSeconds"
    | "faultTimes"
    | "lastFaultClass"
    | "lastFaultCode"
    | "lastFaultAt"
  >,
  now: Date,
  settings: BreakerSettings,
): FleetScopeHealth {
  const recent = recentFaults(row, now, settings.faultWindowSeconds);
  let health = row.state;
  if (
    health === "ok" &&
    (recent > 0 || (row.deferUntil && row.deferUntil > now))
  )
    health = "degraded";
  return {
    kind: row.scopeKind,
    key: row.scopeKey,
    health,
    since: row.since,
    deferUntil: row.deferUntil && row.deferUntil > now ? row.deferUntil : null,
    openUntil: row.openUntil,
    cooldownSeconds: row.cooldownSeconds,
    recentFaults: recent,
    lastFaultClass: row.lastFaultClass,
    lastFaultCode: row.lastFaultCode,
    lastFaultAt: row.lastFaultAt,
  };
}

// fleet list
export async function getFleet(publisherId: string, now: Date = new Date()) {
  const views = await loadPolicyViews(publisherId);
  const settings = resolveBreaker([views.publisher?.breaker]);
  const accounts = await db()
    .select({
      account: publisherSendgridAccount,
      connectionStatus: sendingConnection.status,
    })
    .from(publisherSendgridAccount)
    .leftJoin(
      sendingConnection,
      eq(sendingConnection.accountId, publisherSendgridAccount.id),
    )
    .where(eq(publisherSendgridAccount.publisherId, publisherId))
    .orderBy(publisherSendgridAccount.name, publisherSendgridAccount.id);
  const ids = accounts.map(({ account }) => account.id);
  if (!ids.length) return { generatedAt: now, breaker: settings, trucks: [] };
  const since = new Date(now.getTime() - 24 * 3600 * 1000);
  const [healthRows, activity, accepted, ips, scoped] = await Promise.all([
    db()
      .select()
      .from(sendingTruckHealth)
      .where(inArray(sendingTruckHealth.accountId, ids)),
    db()
      .select({
        accountId: newsletterSendAttempt.accountId,
        sent: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'accepted'))::int`,
        refused: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'refused'))::int`,
      })
      .from(newsletterSendAttempt)
      .where(
        and(
          inArray(newsletterSendAttempt.accountId, ids),
          gte(newsletterSendAttempt.startedAt, since),
        ),
      )
      .groupBy(newsletterSendAttempt.accountId),
    db()
      .select({
        accountId: newsletterSendAttempt.accountId,
        at: sql<Date | null>`max(${newsletterSendAttempt.endedAt})`,
      })
      .from(newsletterSendAttempt)
      .where(
        and(
          inArray(newsletterSendAttempt.accountId, ids),
          eq(newsletterSendAttempt.state, "accepted"),
        ),
      )
      .groupBy(newsletterSendAttempt.accountId),
    db().select().from(sendingIp).where(inArray(sendingIp.accountId, ids)),
    db()
      .select()
      .from(sendingScopePolicy)
      .where(inArray(sendingScopePolicy.accountId, ids)),
  ]);
  const scopeBudgets = await loadScopeBudgets(db(), ids, now);
  const hourStart = windowStart(now, 3600);
  const dayStart = windowStart(now, 86_400);
  const roots = [...new Set(ips.map((ip) => ip.canonicalIpId))];
  const budgets = roots.length
    ? await db()
        .select()
        .from(sendingIpBudget)
        .where(
          and(
            inArray(sendingIpBudget.ipId, roots),
            inArray(sendingIpBudget.windowStart, [hourStart, dayStart]),
          ),
        )
    : [];
  const reserved = (root: string, seconds: number, start: Date) =>
    budgets.find(
      (budget) =>
        budget.ipId === root &&
        budget.windowSeconds === seconds &&
        budget.windowStart.getTime() === start.getTime(),
    )?.reserved ?? 0;
  const capacityOf = (accountId: string): FleetCapacity | null => {
    const own = ips.filter((ip) => ip.accountId === accountId);
    const policies = scoped.filter((policy) => policy.accountId === accountId);
    if (!own.length && !policies.length) return null;
    const found: FleetCapacity[] = [];
    for (const ip of own.filter((candidate) => candidate.status === "active")) {
      const limits = newsletterCapacityLimits(ip, now);
      for (const [window, limit, seconds, start] of [
        ["hourly", limits.hourly, 3600, hourStart],
        ["daily", limits.daily, 86_400, dayStart],
      ] as const) {
        const held = reserved(ip.canonicalIpId, seconds, start);
        found.push({
          scope: { kind: "ip", key: ip.address },
          window,
          limit,
          reserved: held,
          remaining: Math.max(0, limit - held),
        });
      }
    }
    for (const policy of policies)
      for (const w of policyWindows(policy, now, scopeBudgets))
        found.push({
          scope: { kind: policy.scopeKind, key: policy.scopeKey },
          window: w.window,
          limit: w.limit,
          reserved: w.reserved,
          remaining: w.remaining,
        });
    return found.reduce(
      (tightest, next) =>
        next.remaining < tightest.remaining ? next : tightest,
      found[0] ?? {
        scope: null,
        window: "hourly",
        limit: 0,
        reserved: 0,
        remaining: 0,
      },
    );
  };
  const trucks: FleetTruck[] = accounts.map(({ account, connectionStatus }) => {
    const rows = healthRows.filter((row) => row.accountId === account.id);
    const own = rows.find((row) => row.scopeKind === "account");
    const readiness = evaluateReadiness(own, now, settings.readinessTtlSeconds);
    const counts = activity.find((row) => row.accountId === account.id);
    const last = accepted.find((row) => row.accountId === account.id);
    return {
      accountId: account.id,
      name: account.name,
      provider: account.provider,
      sandbox: isSandboxAccount(account),
      trial: isTrialAccount(account),
      capabilities: providerCapabilities(account.provider),
      region: account.region,
      connectionStatus,
      operatorState: account.operatorState,
      stateReason: account.stateReason,
      stateChangedAt: account.stateChangedAt,
      stateChangedBy: account.stateChangedBy,
      pausedByFleet: account.pausedByFleet,
      webhookMode: account.webhookMode,
      allowProviderWrites: account.allowProviderWrites,
      providerWritesSource: account.providerWritesSource,
      webhookSync: account.webhookSync,
      readiness: {
        ready: own?.readiness ? own.readiness.ready : null,
        fresh: readiness.ok || readiness.reason !== "readiness_stale",
        findings: own?.readiness?.findings ?? [],
        warnings: own?.readiness?.warnings ?? [],
        inspectedAt: own?.lastInspectedAt ?? null,
      },
      health: own
        ? scopeHealth(own, now, settings)
        : {
            kind: "account",
            key: "",
            health: "ok",
            since: account.createdAt,
            deferUntil: null,
            openUntil: null,
            cooldownSeconds: 0,
            recentFaults: 0,
            lastFaultClass: null,
            lastFaultCode: null,
            lastFaultAt: null,
          },
      scopes: rows
        .filter((row) => row.scopeKind !== "account")
        .map((row) => scopeHealth(row, now, settings)),
      capacity: capacityOf(account.id),
      sent24h: counts?.sent ?? 0,
      refused24h: counts?.refused ?? 0,
      lastAcceptedAt: last?.at ? new Date(last.at) : null,
    };
  });
  return { generatedAt: now, breaker: settings, trucks };
}
